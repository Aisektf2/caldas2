import {
  CALDAS_ROAD_NODES,
  CALDAS_URBAN_BOUNDS,
  clampToBounds,
  getRoadNodeById,
  getRoadSegmentBetween,
  getTerrainSlopeXZ,
  haversineMeters,
  isInsideParquePlazaXZ,
  isNearAnyRoadXZ,
  isOnAsphaltRoadXZ,
  latLngToMetersXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
  projectToSidewalkXZ,
  queryStaticCollidersNear,
  xToLng,
  zToLat,
} from './geo';
import { mustStopForSignal } from './trafficSignals';
import type {
  InputSnapshot,
  Pedestrian,
  PlayerState,
  StaticCollider,
  UrbanBounds,
  Vehicle,
} from './types';

// Pre-allocated scratch buffers for zero-GC hot loops
const _colRes = { dx: 0, dz: 0, hit: false };
const _pushPtRes = { x: 0, z: 0, hit: false };
const _pushVehRes = { x: 0, z: 0, hit: false, normalX: 0, normalZ: 0 };
let _vehXBuf = new Float64Array(64);
let _vehZBuf = new Float64Array(64);
let _pedXBuf = new Float64Array(96);
let _pedZBuf = new Float64Array(96);

function ensureVehBuffers(n: number): void {
  if (_vehXBuf.length < n) {
    _vehXBuf = new Float64Array(n * 2);
    _vehZBuf = new Float64Array(n * 2);
  }
}

function ensurePedBuffers(n: number): void {
  if (_pedXBuf.length < n) {
    _pedXBuf = new Float64Array(n * 2);
    _pedZBuf = new Float64Array(n * 2);
  }
}

export function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function resolveCircleAgainstColliderInPlace(
  x: number,
  z: number,
  radius: number,
  col: StaticCollider
): boolean {
  if (col.kind === 'circle') {
    const vx = x - col.x;
    const vz = z - col.z;
    const minDist = col.radius + radius;
    const distSq = vx * vx + vz * vz;
    if (distSq < minDist * minDist) {
      if (distSq < 1e-8) {
        _colRes.dx = minDist;
        _colRes.dz = 0;
        _colRes.hit = true;
        return true;
      }
      const dist = Math.sqrt(distSq);
      const push = minDist - dist;
      _colRes.dx = (vx / dist) * push;
      _colRes.dz = (vz / dist) * push;
      _colRes.hit = true;
      return true;
    }
    return false;
  }

  if (col.kind === 'poly') {
    // Fast bounding circle reject
    const bdx = x - col.x;
    const bdz = z - col.z;
    const maxR = col.radius + radius;
    if (bdx * bdx + bdz * bdz >= maxR * maxR) return false;

    const pts = col.pts;
    const n = pts.length;
    let minDistSq = Infinity;
    let bestCx = x;
    let bestCz = z;
    let inside = false;

    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = pts[j][0];
      const az = pts[j][1];
      const bx = pts[i][0];
      const bz = pts[i][1];

      // Ray-cast point-in-polygon parity test
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) {
        inside = !inside;
      }

      // Closest point on edge a -> b
      const ex = bx - ax;
      const ez = bz - az;
      const lenSq = ex * ex + ez * ez;
      let t = 0;
      if (lenSq > 1e-6) {
        t = ((x - ax) * ex + (z - az) * ez) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const cx = ax + t * ex;
      const cz = az + t * ez;
      const dx = x - cx;
      const dz = z - cz;
      const dSq = dx * dx + dz * dz;
      if (dSq < minDistSq) {
        minDistSq = dSq;
        bestCx = cx;
        bestCz = cz;
      }
    }

    if (!inside && minDistSq >= radius * radius) {
      return false;
    }

    const dist = Math.sqrt(minDistSq);
    if (inside) {
      // Push outward past nearest edge
      if (dist > 1e-5) {
        const push = dist + radius;
        _colRes.dx = ((bestCx - x) / dist) * push;
        _colRes.dz = ((bestCz - z) / dist) * push;
      } else {
        const ox = x - col.x;
        const oz = z - col.z;
        const oLen = Math.hypot(ox, oz) || 1;
        _colRes.dx = (ox / oLen) * radius;
        _colRes.dz = (oz / oLen) * radius;
      }
      _colRes.hit = true;
      return true;
    }

    if (dist > 1e-5) {
      const push = radius - dist;
      _colRes.dx = ((x - bestCx) / dist) * push;
      _colRes.dz = ((z - bestCz) / dist) * push;
    } else {
      const ox = x - col.x;
      const oz = z - col.z;
      const oLen = Math.hypot(ox, oz) || 1;
      _colRes.dx = (ox / oLen) * radius;
      _colRes.dz = (oz / oLen) * radius;
    }
    _colRes.hit = true;
    return true;
  }

  // Exact circle-vs-AABB resolution (smooth corner sliding, zero snagging!)
  const minX = col.x - col.halfW;
  const maxX = col.x + col.halfW;
  const minZ = col.z - col.halfD;
  const maxZ = col.z + col.halfD;
  const closestX = x < minX ? minX : x > maxX ? maxX : x;
  const closestZ = z < minZ ? minZ : z > maxZ ? maxZ : z;
  const vx = x - closestX;
  const vz = z - closestZ;
  const distSq = vx * vx + vz * vz;

  if (distSq >= radius * radius) {
    return false;
  }

  if (distSq > 0.00001) {
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    _colRes.dx = (vx / dist) * push;
    _colRes.dz = (vz / dist) * push;
    _colRes.hit = true;
    return true;
  }

  // Center is inside box: push out along shallowest axis
  const penLeft = x - minX + radius;
  const penRight = maxX - x + radius;
  const penTop = z - minZ + radius;
  const penBottom = maxZ - z + radius;
  const minPen = Math.min(penLeft, penRight, penTop, penBottom);
  if (minPen === penLeft) {
    _colRes.dx = -penLeft;
    _colRes.dz = 0;
  } else if (minPen === penRight) {
    _colRes.dx = penRight;
    _colRes.dz = 0;
  } else if (minPen === penTop) {
    _colRes.dx = 0;
    _colRes.dz = -penTop;
  } else {
    _colRes.dx = 0;
    _colRes.dz = penBottom;
  }
  _colRes.hit = true;
  return true;
}

function pushPointOutOfWorldInPlace(x: number, z: number, radius: number): void {
  let outX = x;
  let outZ = z;
  let hit = false;

  const nearby = queryStaticCollidersNear(outX, outZ, radius + 2.5);
  const len = nearby.length;
  if (len > 0) {
    for (let pass = 0; pass < 2; pass++) {
      let any = false;
      for (let i = 0; i < len; i++) {
        if (resolveCircleAgainstColliderInPlace(outX, outZ, radius, nearby[i])) {
          outX += _colRes.dx;
          outZ += _colRes.dz;
          hit = true;
          any = true;
        }
      }
      if (!any) break;
    }
  }

  _pushPtRes.x = outX;
  _pushPtRes.z = outZ;
  _pushPtRes.hit = hit;
}

export function pushPointOutOfWorld(
  x: number,
  z: number,
  radius: number
): { x: number; z: number; hit: boolean } {
  pushPointOutOfWorldInPlace(x, z, radius);
  return { x: _pushPtRes.x, z: _pushPtRes.z, hit: _pushPtRes.hit };
}

/**
 * Oriented 3-sphere vehicle hull collision (front bumper, center, rear bumper)
 * so long vehicles (taxis, SUVs, chivas) NEVER clip their nose or tail into buildings or props.
 */
function pushVehicleOutOfWorldInPlace(
  x: number,
  z: number,
  heading: number,
  lengthM: number,
  widthM: number
): void {
  let outX = x;
  let outZ = z;
  let hit = false;
  let totalNx = 0;
  let totalNz = 0;

  const sphereR = Math.max(0.45, widthM * 0.48);
  const halfSpan = Math.max(0, lengthM * 0.5 - sphereR);
  const fx = Math.cos(heading);
  const fz = Math.sin(heading);
  const useThree = halfSpan > 0.25;

  const nearby = queryStaticCollidersNear(outX, outZ, lengthM * 0.65 + 2.0);
  const len = nearby.length;
  if (len > 0) {
    for (let pass = 0; pass < 2; pass++) {
      let any = false;
      const sphereCount = useThree ? 3 : 1;
      for (let s = 0; s < sphereCount; s++) {
        const off = useThree ? (s === 0 ? -halfSpan : s === 1 ? 0 : halfSpan) : 0;
        const sx = outX + fx * off;
        const sz = outZ + fz * off;
        for (let i = 0; i < len; i++) {
          if (resolveCircleAgainstColliderInPlace(sx, sz, sphereR, nearby[i])) {
            outX += _colRes.dx;
            outZ += _colRes.dz;
            totalNx += _colRes.dx;
            totalNz += _colRes.dz;
            hit = true;
            any = true;
          }
        }
      }
      if (!any) break;
    }
  }

  const nLen = Math.hypot(totalNx, totalNz);
  _pushVehRes.x = outX;
  _pushVehRes.z = outZ;
  _pushVehRes.hit = hit;
  _pushVehRes.normalX = nLen > 0.0001 ? totalNx / nLen : 0;
  _pushVehRes.normalZ = nLen > 0.0001 ? totalNz / nLen : 0;
}

export function stepPlayerOnFoot(
  player: PlayerState,
  input: InputSnapshot,
  dt: number,
  bounds: UrbanBounds,
  camYaw: number,
  callbacks?: {
    onJump?: () => void;
    onLand?: () => void;
  }
): void {
  if (player.hitFlash > 0) {
    player.hitFlash = Math.max(0, player.hitFlash - dt * 3.5);
  }

  let vertY = player.verticalY ?? 0;
  let vertVel = player.verticalVel ?? 0;
  const grounded = vertY <= 0.02;

  if (input.jumpJustPressed && grounded) {
    vertVel = 7.4;
    vertY = 0.025;
    player.stamina = Math.max(0, player.stamina - 6);
    callbacks?.onJump?.();
  }

  if (vertY > 0 || vertVel > 0) {
    vertVel -= 22.0 * dt;
    vertY += vertVel * dt;
    if (vertY <= 0) {
      if (vertVel < -3.8) {
        callbacks?.onLand?.();
      }
      vertY = 0;
      vertVel = 0;
    }
  }
  player.verticalY = vertY;
  player.verticalVel = vertVel;

  const digitalFwd = (input.up ? 1 : 0) - (input.down ? 1 : 0);
  const digitalStrafe = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  const analogFwd = -(input.analogMoveY ?? 0);
  const analogStrafe = input.analogMoveX ?? 0;

  const fwdInput = digitalFwd !== 0 ? digitalFwd : analogFwd;
  const strafeInput = digitalStrafe !== 0 ? digitalStrafe : analogStrafe;
  const moveMag = Math.min(1, Math.hypot(fwdInput, strafeInput));

  const hasMove = moveMag > 0.05;
  const sprintWanted = input.sprint ?? input.sprintOrBrake;
  const sprinting = hasMove && moveMag > 0.45 && sprintWanted && player.stamina > 4;

  if (sprinting && grounded) {
    player.stamina = Math.max(0, player.stamina - dt * 22);
  } else if (!sprinting) {
    player.stamina = Math.min(100, player.stamina + dt * 18);
  }

  const targetSpeed = !hasMove ? 0 : (sprinting ? 7.8 : 4.5) * moveMag;
  const speedRate = grounded ? (hasMove ? 13.5 : 17.0) : 5.5;
  player.speed += (targetSpeed - player.speed) * Math.min(1, dt * speedRate);

  if (hasMove) {
    const fwdX = Math.cos(camYaw);
    const fwdZ = Math.sin(camYaw);
    const rightX = -fwdZ;
    const rightZ = fwdX;

    let moveX = fwdX * fwdInput + rightX * strafeInput;
    let moveZ = fwdZ * fwdInput + rightZ * strafeInput;
    const len = Math.hypot(moveX, moveZ) || 1;
    moveX /= len;
    moveZ /= len;

    const desiredHeading = Math.atan2(moveZ, moveX);
    const diff = normalizeAngle(desiredHeading - player.heading);
    player.heading = normalizeAngle(player.heading + diff * Math.min(1, dt * (grounded ? 15 : 8)));

    const nextX = lngToX(player.lng) + moveX * player.speed * dt;
    const nextZ = latToZ(player.lat) + moveZ * player.speed * dt;
    pushPointOutOfWorldInPlace(nextX, nextZ, 0.58);
    const nLat = zToLat(_pushPtRes.z);
    const nLng = xToLng(_pushPtRes.x);
    player.lat = nLat < bounds.south ? bounds.south : nLat > bounds.north ? bounds.north : nLat;
    player.lng = nLng < bounds.west ? bounds.west : nLng > bounds.east ? bounds.east : nLng;
    if (grounded) {
      player.walkPhase += dt * (sprinting ? 14.5 : 9.2 * Math.max(0.45, moveMag));
    }
  } else {
    player.walkPhase *= Math.exp(-9 * dt);
  }
}

export function stepVehiclePhysics(
  v: Vehicle,
  throttle: number,
  steer: number,
  handbrake: boolean,
  gripMultiplier: number,
  dt: number,
  bounds: UrbanBounds,
  onSkid?: (lat: number, lng: number) => void,
  onCrash?: (lat: number, lng: number, severity: number) => void
): void {
  if (v.hitFlash > 0) v.hitFlash = Math.max(0, v.hitFlash - dt * 4);

  const curX = lngToX(v.lng);
  const curZ = latToZ(v.lat);
  const onRoad = isNearAnyRoadXZ(curX, curZ, 5.5);
  const surfaceGrip = onRoad ? 1.0 : v.kind === 'suv' || v.kind === 'moto' ? 0.9 : 0.78;
  const effGrip = gripMultiplier * surfaceGrip;

  const prevSpeed = v.speed;
  const absSpeed = Math.abs(v.speed);
  const speedNorm = Math.min(1, absSpeed / Math.max(12, v.maxSpeed));

  // Speed-sensitive steering geometry: agile at low speed, stable and progressive at high speed
  const maxSteerAngle = 0.54 * (1 - 0.42 * speedNorm * speedNorm);
  const targetSteer = steer * maxSteerAngle;
  const steerLerpRate = Math.abs(steer) < 0.05 ? 14.0 : 10.5;
  v.steerAngle += (targetSteer - v.steerAngle) * Math.min(1, dt * steerLerpRate);

  // Longitudinal engine torque, aero drag, slope gravity, and GTA-style brake-before-reverse
  const slope = getTerrainSlopeXZ(curX, curZ, v.heading);
  const slopeAccel = -Math.sin(slope.pitch) * 6.5;

  v.braking = false;
  v.reversing = false;
  v.handbraking = handbrake;

  const fwdNorm = Math.max(0, v.speed / Math.max(1, v.maxSpeed));
  const torqueCurve = 1.26 - 0.52 * fwdNorm * fwdNorm;
  const aeroDrag = 0.00046 * v.speed * absSpeed;

  if (handbrake) {
    v.braking = true;
    const hbDecel = (11.5 + v.accel * 0.48) * effGrip;
    if (absSpeed <= hbDecel * dt) {
      v.speed = 0;
    } else {
      v.speed -= Math.sign(v.speed) * hbDecel * dt;
    }
  } else if (throttle > 0) {
    if (v.speed < -0.5) {
      v.braking = true;
      v.speed += v.accel * 2.4 * throttle * dt;
    } else {
      v.speed += (v.accel * torqueCurve * throttle - aeroDrag + slopeAccel) * dt;
    }
  } else if (throttle < 0) {
    if (v.speed > 0.75) {
      // Service braking first (brake lights flare without jumping directly into reverse)
      v.braking = true;
      v.speed += (v.accel * 2.55 * effGrip * throttle - aeroDrag + slopeAccel) * dt;
      if (v.speed < 0) v.speed = 0;
    } else {
      v.reversing = true;
      v.speed += (v.accel * 0.62 * throttle - aeroDrag + slopeAccel) * dt;
    }
  } else {
    // Natural coasting: rolling resistance + aerodynamic drag + gravity on slopes
    v.speed += (slopeAccel - aeroDrag) * dt;
    v.speed *= Math.exp(-0.92 * dt);
    if (Math.abs(v.speed) < 0.08 && Math.abs(v.lateralSpeed) < 0.08 && Math.abs(slopeAccel) < 0.25) {
      v.speed = 0;
    }
  }

  v.speed = Math.max(-v.maxSpeed * 0.36, Math.min(v.maxSpeed, v.speed));

  // Simulated 5-speed gearbox & engine RPM for audio/HUD feedback
  if (v.speed < -0.25) {
    v.gear = 0;
    v.rpmNorm = Math.min(1, 0.22 + (Math.abs(v.speed) / (v.maxSpeed * 0.36)) * 0.65);
  } else {
    const ratio = Math.max(0, Math.min(0.999, v.speed / Math.max(1, v.maxSpeed)));
    const gear = Math.min(5, Math.floor(ratio * 4.99) + 1);
    const gearLow = (gear - 1) / 5;
    const gearSpan = 1 / 5;
    const inGearRatio = Math.max(0, Math.min(1, (ratio - gearLow) / gearSpan));
    v.gear = gear;
    v.rpmNorm = Math.min(1, 0.2 + inGearRatio * 0.76 + (throttle > 0 ? 0.08 : 0));
  }

  // Steering yaw rate with handbrake oversteer & counter-steer drift control
  const lowSpeedFactor = Math.min(1, Math.max(absSpeed, Math.abs(v.lateralSpeed) * 0.5) / 5.0);
  const reverseSign = v.speed >= -0.15 ? 1 : -1;
  const steerNorm = v.steerAngle / 0.54;
  const handbrakeYawMult = handbrake && absSpeed > 3.5 ? 1.38 : 1.0;
  const counterSteerBoost =
    Math.abs(v.lateralSpeed) > 2.2 && steerNorm * v.lateralSpeed < 0 ? 1.18 : 1.0;
  const yawRate =
    steerNorm *
    v.turnRate *
    lowSpeedFactor *
    reverseSign *
    handbrakeYawMult *
    counterSteerBoost *
    (0.68 + 0.32 * effGrip);

  // Transform world velocity vector into rotated vehicle frame (true drift inertia!)
  const oldFwdX = Math.cos(v.heading);
  const oldFwdZ = Math.sin(v.heading);
  const oldRightX = -oldFwdZ;
  const oldRightZ = oldFwdX;
  const worldVx = oldFwdX * v.speed + oldRightX * v.lateralSpeed;
  const worldVz = oldFwdZ * v.speed + oldRightZ * v.lateralSpeed;

  v.heading = normalizeAngle(v.heading + yawRate * dt);

  const fwdX = Math.cos(v.heading);
  const fwdZ = Math.sin(v.heading);
  const rightX = -fwdZ;
  const rightZ = fwdX;

  v.speed = worldVx * fwdX + worldVz * fwdZ;
  v.lateralSpeed = worldVx * rightX + worldVz * rightZ;

  // Lateral tire friction force (grippy on tarmac, smooth controlled slides on handbrake/rain/offroad)
  const maxLatAccel = (handbrake ? 5.6 : 22.5) * effGrip;
  const desiredLatDrop = v.lateralSpeed * (1 - Math.exp(-(handbrake ? 2.8 : 11.5) * effGrip * dt));
  const clampedLatDrop = Math.max(-maxLatAccel * dt, Math.min(maxLatAccel * dt, desiredLatDrop));
  v.lateralSpeed -= clampedLatDrop;

  // Tire slip scrubs a touch of forward energy
  const slipScrub = Math.min(0.45, Math.abs(v.lateralSpeed) * 0.018);
  v.speed *= Math.exp(-slipScrub * dt);

  // 2nd-order suspension pitch, roll, and bump bounce
  const longAccel = (v.speed - prevSpeed) / Math.max(0.005, dt);
  const targetPitch = Math.max(-0.14, Math.min(0.14, -longAccel * 0.0045));
  v.pitchImpulse += (targetPitch - v.pitchImpulse) * Math.min(1, dt * 11);

  const latG = yawRate * v.speed;
  const targetRoll =
    v.kind === 'moto'
      ? Math.max(-0.44, Math.min(0.44, -steerNorm * Math.min(1, absSpeed / 12) * 0.48))
      : Math.max(-0.16, Math.min(0.16, latG * 0.0052 + v.lateralSpeed * 0.012));
  v.rollAngle = (v.rollAngle ?? 0) + (targetRoll - (v.rollAngle ?? 0)) * Math.min(1, dt * 11);

  let suspOffset = v.suspOffset ?? 0;
  let suspVel = v.suspVel ?? 0;
  if (!onRoad && absSpeed > 4.5) {
    suspVel += (Math.sin(curX * 1.9 + curZ * 2.3) * 0.32) * dt * 12;
  }
  const springForce = -135 * suspOffset - 15 * suspVel;
  suspVel += springForce * dt;
  suspOffset = Math.max(-0.16, Math.min(0.16, suspOffset + suspVel * dt));
  v.suspOffset = suspOffset;
  v.suspVel = suspVel;

  // Dual rear tire skid marks during handbrake or high lateral slip
  if (onSkid && absSpeed > 6.5 && (handbrake || Math.abs(v.lateralSpeed) > 2.8)) {
    if (Math.random() < 0.72) {
      const rearOffset = -v.lengthM * 0.34;
      const trackSide = v.kind === 'moto' ? 0 : (Math.random() < 0.5 ? -1 : 1) * (v.widthM * 0.36);
      const skX = curX + fwdX * rearOffset + rightX * trackSide;
      const skZ = curZ + fwdZ * rearOffset + rightZ * trackSide;
      onSkid(zToLat(skZ), xToLng(skX));
    }
  }

  const rawX = curX + (fwdX * v.speed + rightX * v.lateralSpeed) * dt;
  const rawZ = curZ + (fwdZ * v.speed + rightZ * v.lateralSpeed) * dt;

  pushVehicleOutOfWorldInPlace(rawX, rawZ, v.heading, v.lengthM, v.widthM);

  if (_pushVehRes.hit) {
    const velX = fwdX * v.speed + rightX * v.lateralSpeed;
    const velZ = fwdZ * v.speed + rightZ * v.lateralSpeed;
    const nx = _pushVehRes.normalX;
    const nz = _pushVehRes.normalZ;
    const intoWallSpeed = Math.max(0, -(velX * nx + velZ * nz));

    if (intoWallSpeed > 6.5) {
      const sev = Math.min(1, intoWallSpeed / v.maxSpeed);
      v.hp = Math.max(0, v.hp - sev * 18);
      v.frontDamage = Math.min(1, v.frontDamage + sev * 0.35);
      v.hitFlash = 1;
      v.suspVel = (v.suspVel ?? 0) + 1.15 * sev;
      // Bounce along normal while retaining some tangential slide
      const tangVx = velX + intoWallSpeed * nx;
      const tangVz = velZ + intoWallSpeed * nz;
      const postVx = tangVx * 0.65 + nx * intoWallSpeed * 0.24;
      const postVz = tangVz * 0.65 + nz * intoWallSpeed * 0.24;
      v.speed = postVx * fwdX + postVz * fwdZ;
      v.lateralSpeed = postVx * rightX + postVz * rightZ;
      onCrash?.(v.lat, v.lng, sev);
    } else {
      // Smooth wall slide: shed inward normal velocity cleanly while preserving tangential speed
      const postVx = velX + intoWallSpeed * nx * 1.05;
      const postVz = velZ + intoWallSpeed * nz * 1.05;
      v.speed = (postVx * fwdX + postVz * fwdZ) * 0.94;
      v.lateralSpeed = (postVx * rightX + postVz * rightZ) * 0.55;
    }
  }

  const rawLat = zToLat(_pushVehRes.z);
  const rawLng = xToLng(_pushVehRes.x);
  const clampedLat = rawLat < bounds.south ? bounds.south : rawLat > bounds.north ? bounds.north : rawLat;
  const clampedLng = rawLng < bounds.west ? bounds.west : rawLng > bounds.east ? bounds.east : rawLng;
  if (
    clampedLat === bounds.north ||
    clampedLat === bounds.south ||
    clampedLng === bounds.west ||
    clampedLng === bounds.east
  ) {
    v.speed *= 0.5;
  }
  v.lat = clampedLat;
  v.lng = clampedLng;
}

export function stepTrafficAI(
  vehicles: Vehicle[],
  player: PlayerState,
  gripMultiplier: number,
  dt: number,
  timeSec = 0,
  callbacks?: {
    onNpcHonk?: (v: Vehicle, distToPlayerM: number) => void;
  },
  hijackingVehicleId?: string | null
): void {
  const playerOnFoot = player.vehicleId === null;
  const playerX = lngToX(player.lng);
  const playerZ = latToZ(player.lat);
  const vCount = vehicles.length;
  ensureVehBuffers(vCount);
  for (let i = 0; i < vCount; i++) {
    _vehXBuf[i] = lngToX(vehicles[i].lng);
    _vehZBuf[i] = latToZ(vehicles[i].lat);
  }

  for (let i = 0; i < vCount; i++) {
    const v = vehicles[i];
    if (v.hitFlash > 0) v.hitFlash = Math.max(0, v.hitFlash - dt * 4);
    if (v.occupiedBy !== 'npc' || v.hp <= 0 || (hijackingVehicleId && v.id === hijackingVehicleId)) continue;

    const vx = _vehXBuf[i];
    const vz = _vehZBuf[i];

    // Police pursuit mode
    if (v.kind === 'police' && player.wantedLevel >= 1 && !player.wantedEscaping) {
      v.sirenOn = true;
      const dist = Math.hypot(playerX - vx, playerZ - vz);
      const targetAngle = Math.atan2(playerZ - vz, playerX - vx);
      const diff = normalizeAngle(targetAngle - v.heading);
      const steer = Math.max(-1, Math.min(1, diff * 1.8));
      const throttle = dist > 9 ? 1 : 0.35;
      stepVehiclePhysics(v, throttle, steer, false, gripMultiplier, dt, CALDAS_URBAN_BOUNDS);
      _vehXBuf[i] = lngToX(v.lng);
      _vehZBuf[i] = latToZ(v.lat);
      continue;
    }

    if (v.kind === 'police' && player.wantedLevel === 0) {
      v.sirenOn = false;
    }

    const targetNode = getRoadNodeById(v.aiTargetNodeId) ?? CALDAS_ROAD_NODES[0];
    const dx = lngToX(targetNode.lng) - vx;
    const dz = latToZ(targetNode.lat) - vz;
    const dist = Math.hypot(dx, dz);

    if (dist < 8.5) {
      const neighbors = targetNode.neighbors;
      const nLen = neighbors.length;
      let validCount = 0;
      for (let k = 0; k < nLen; k++) {
        if (neighbors[k] !== v.aiPrevNodeId) validCount++;
      }
      let nextId = targetNode.id;
      if (validCount > 0) {
        let pick = Math.floor(Math.random() * validCount);
        for (let k = 0; k < nLen; k++) {
          if (neighbors[k] !== v.aiPrevNodeId) {
            if (pick === 0) {
              nextId = neighbors[k];
              break;
            }
            pick--;
          }
        }
      } else if (nLen > 0) {
        nextId = neighbors[Math.floor(Math.random() * nLen)];
      }
      v.aiPrevNodeId = targetNode.id;
      v.aiTargetNodeId = nextId;
    }

    const desiredAngle = Math.atan2(dz, dx);
    const diff = normalizeAngle(desiredAngle - v.heading);
    v.heading = normalizeAngle(v.heading + diff * Math.min(1, dt * 4.5));
    v.steerAngle = Math.max(-0.35, Math.min(0.35, diff * 0.5));

    const fwdX = Math.cos(v.heading);
    const fwdZ = Math.sin(v.heading);
    const rightX = -fwdZ;
    const rightZ = fwdX;

    let desiredSpeed = Math.min(v.maxSpeed * 0.42, 13.0) * gripMultiplier;
    let yieldingForPlayer = false;
    let distToPlayer = Infinity;

    // 1. Obey functional Caldas traffic lights at real intersections
    if (dist > 9.5 && dist < 21.5 && mustStopForSignal(targetNode.id, dx, dz, timeSec)) {
      if (dist <= 13.5) {
        desiredSpeed = 0;
      } else {
        desiredSpeed = Math.min(desiredSpeed, (dist - 11.5) * 1.4);
      }
    }

    // 2. Polite yielding: NEVER run over an on-foot player standing in the street — brake & honk!
    if (playerOnFoot) {
      const relX = playerX - vx;
      const relZ = playerZ - vz;
      if (Math.abs(relX) < 19 && Math.abs(relZ) < 19) {
        const fwdDist = relX * fwdX + relZ * fwdZ;
        const latDist = Math.abs(relX * rightX + relZ * rightZ);
        const stopClearance = v.lengthM * 0.5 + 3.4;

        if (fwdDist > 0.5 && fwdDist < 17.5 && latDist < v.widthM * 0.5 + 1.55) {
          yieldingForPlayer = true;
          distToPlayer = Math.hypot(relX, relZ);
          if (fwdDist <= stopClearance + 1.4) {
            desiredSpeed = 0;
          } else {
            desiredSpeed = Math.min(desiredSpeed, Math.max(0, (fwdDist - stopClearance) * 1.35));
          }
        }
      }
    }

    // 3. Respect vehicles stopped ahead in same lane so traffic queues neatly at red lights
    for (let j = 0; j < vCount; j++) {
      if (j === i) continue;
      const relX = _vehXBuf[j] - vx;
      if (relX > 20 || relX < -20) continue;
      const relZ = _vehZBuf[j] - vz;
      if (relZ > 20 || relZ < -20) continue;
      const fwdDist = relX * fwdX + relZ * fwdZ;
      const other = vehicles[j];
      const minGap = (v.lengthM + other.lengthM) * 0.5 + 3.2;
      if (fwdDist > 0 && fwdDist < minGap + 8.5) {
        const latDist = Math.abs(relX * rightX + relZ * rightZ);
        if (latDist < (v.widthM + other.widthM) * 0.48 + 0.5) {
          if (fwdDist <= minGap) {
            desiredSpeed = 0;
          } else {
            desiredSpeed = Math.min(desiredSpeed, Math.max(0, (fwdDist - minGap) * 1.4));
          }
        }
      }
    }

    if (yieldingForPlayer) {
      v.aiWaitTimer -= dt;
      if (v.aiWaitTimer <= 0 && v.speed < 3.5) {
        v.aiWaitTimer = 1.45 + Math.random() * 0.75;
        callbacks?.onNpcHonk?.(v, distToPlayer);
      }
    } else {
      v.aiWaitTimer = Math.min(v.aiWaitTimer, 0.35);
    }

    const brakeRate = desiredSpeed < v.speed ? 9.5 : 3.5;
    v.speed += (desiredSpeed - v.speed) * Math.min(1, dt * brakeRate);
    if (desiredSpeed === 0 && Math.abs(v.speed) < 0.15) {
      v.speed = 0;
    }

    if (v.speed !== 0) {
      const rawX = vx + fwdX * v.speed * dt;
      const rawZ = vz + fwdZ * v.speed * dt;
      pushVehicleOutOfWorldInPlace(rawX, rawZ, v.heading, v.lengthM, v.widthM);
      v.lat = zToLat(_pushVehRes.z);
      v.lng = xToLng(_pushVehRes.x);
      _vehXBuf[i] = _pushVehRes.x;
      _vehZBuf[i] = _pushVehRes.z;
    }
  }
}

export function stepPedestrians(
  peds: Pedestrian[],
  player: PlayerState,
  vehicles: Vehicle[],
  dt: number
): void {
  // Precompute fast moving vehicles (> 9 m/s) once outside the ped loop
  const vCount = vehicles.length;
  ensureVehBuffers(vCount);
  let fastCount = 0;
  for (let i = 0; i < vCount; i++) {
    const v = vehicles[i];
    if (Math.abs(v.speed) >= 9) {
      _vehXBuf[fastCount] = lngToX(v.lng);
      _vehZBuf[fastCount] = latToZ(v.lat);
      fastCount++;
    }
  }

  const bSouth = CALDAS_URBAN_BOUNDS.south;
  const bNorth = CALDAS_URBAN_BOUNDS.north;
  const bWest = CALDAS_URBAN_BOUNDS.west;
  const bEast = CALDAS_URBAN_BOUNDS.east;

  for (let p = 0; p < peds.length; p++) {
    const ped = peds[p];
    if (ped.hitFlash > 0) ped.hitFlash = Math.max(0, ped.hitFlash - dt * 3.5);

    if (ped.state === 'ko') {
      ped.koTimer -= dt;
      if (ped.koTimer <= 0) {
        ped.state = 'walk';
      }
      continue;
    }

    const px = lngToX(ped.lng);
    const pz = latToZ(ped.lat);
    let threatVecX = 0;
    let threatVecZ = 0;

    for (let i = 0; i < fastCount; i++) {
      const dx = px - _vehXBuf[i];
      if (dx > 14 || dx < -14) continue;
      const dz = pz - _vehZBuf[i];
      if (dz > 14 || dz < -14) continue;
      const dSq = dx * dx + dz * dz;
      if (dSq < 196 && dSq > 0.01) {
        const invD = 1 / Math.sqrt(dSq);
        threatVecX += dx * invD;
        threatVecZ += dz * invD;
      }
    }

    if (threatVecX !== 0 || threatVecZ !== 0) {
      ped.state = 'flee';
      ped.heading = Math.atan2(threatVecZ, threatVecX);
      const fleeSpeed = 4.6;
      const nx = px + Math.cos(ped.heading) * fleeSpeed * dt;
      const nz = pz + Math.sin(ped.heading) * fleeSpeed * dt;
      pushPointOutOfWorldInPlace(nx, nz, 0.45);
      const nLat = zToLat(_pushPtRes.z);
      const nLng = xToLng(_pushPtRes.x);
      ped.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
      ped.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
      ped.walkPhase += dt * 13;
      continue;
    }

    ped.state = 'walk';

    let nx = px;
    let nz = pz;

    if (ped.targetNodeId === 'plaza') {
      // Stroll smoothly in a gentle loop inside cobble Parque Principal plaza
      const rad = Math.hypot(px, pz) || 1;
      const tangX = -pz / rad;
      const tangZ = px / rad;
      const radialCorrection = (14.5 - rad) * 0.25;
      const dirX = tangX + (px / rad) * radialCorrection;
      const dirZ = tangZ + (pz / rad) * radialCorrection;
      const targetAngle = Math.atan2(dirZ, dirX);
      const diff = normalizeAngle(targetAngle - ped.heading);
      ped.heading = normalizeAngle(ped.heading + diff * Math.min(1, dt * 4));
      nx = px + Math.cos(ped.heading) * ped.speed * dt;
      nz = pz + Math.sin(ped.heading) * ped.speed * dt;
      // Keep inside cobble plaza away from perimeter street curbs
      if (nx > 19.5) nx = 19.5;
      if (nx < -19.5) nx = -19.5;
      if (nz > 20.5) nz = 20.5;
      if (nz < -20.5) nz = -20.5;
    } else {
      const targetNode = getRoadNodeById(ped.targetNodeId) ?? CALDAS_ROAD_NODES[0];
      const tx = lngToX(targetNode.lng);
      const tz = latToZ(targetNode.lat);
      const prevNode = ped.prevNodeId ? getRoadNodeById(ped.prevNodeId) : undefined;
      const seg = prevNode ? getRoadSegmentBetween(prevNode.id, targetNode.id) : undefined;

      let side: 1 | -1 = ped.sidewalkSide ?? 1;
      let offX = 0;
      let offZ = 0;
      if (seg && seg.roadClass !== 5) {
        const svx = seg.bx - seg.ax;
        const svz = seg.bz - seg.az;
        const sLen = Math.hypot(svx, svz) || 1;
        const nX = -svz / sLen;
        const nZ = svx / sLen;
        const swOffset = seg.widthM * 0.5 + 1.38;
        offX = nX * swOffset * side;
        offZ = nZ * swOffset * side;
      } else {
        const vx = tx - px;
        const vz = tz - pz;
        const vLen = Math.hypot(vx, vz) || 1;
        offX = (-vz / vLen) * 4.9 * side;
        offZ = (vx / vLen) * 4.9 * side;
      }

      const goalX = tx + offX;
      const goalZ = tz + offZ;
      const dx = goalX - px;
      const dz = goalZ - pz;
      const distSq = dx * dx + dz * dz;

      if (distSq < 20) {
        const neighbors = targetNode.neighbors;
        let nextId = targetNode.id;
        if (neighbors.length > 0) {
          let nonBackCount = 0;
          for (let k = 0; k < neighbors.length; k++) {
            if (neighbors[k] !== ped.prevNodeId) nonBackCount++;
          }
          if (nonBackCount > 0) {
            let pick = Math.floor(Math.random() * nonBackCount);
            for (let k = 0; k < neighbors.length; k++) {
              if (neighbors[k] !== ped.prevNodeId) {
                if (pick === 0) {
                  nextId = neighbors[k];
                  break;
                }
                pick--;
              }
            }
          } else {
            nextId = neighbors[Math.floor(Math.random() * neighbors.length)];
          }
        }
        ped.prevNodeId = targetNode.id;
        ped.targetNodeId = nextId;
        const newSeg = getRoadSegmentBetween(targetNode.id, nextId);
        if (newSeg && newSeg.roadClass !== 5) {
          const nvx = newSeg.bx - newSeg.ax;
          const nvz = newSeg.bz - newSeg.az;
          const nLen = Math.hypot(nvx, nvz) || 1;
          const nX = -nvz / nLen;
          const nZ = nvx / nLen;
          const signed = (px - tx) * nX + (pz - tz) * nZ;
          side = signed >= 0 ? 1 : -1;
          ped.sidewalkSide = side;
        }
      }

      const targetAngle = Math.atan2(dz, dx);
      const diff = normalizeAngle(targetAngle - ped.heading);
      ped.heading = normalizeAngle(ped.heading + diff * Math.min(1, dt * 5));

      nx = px + Math.cos(ped.heading) * ped.speed * dt;
      nz = pz + Math.sin(ped.heading) * ped.speed * dt;

      // Keep walking street pedestrians off the drivable asphalt lane (except briefly right at intersections)
      const nodeCenterDistSq = (tx - nx) * (tx - nx) + (tz - nz) * (tz - nz);
      if (nodeCenterDistSq > 42 && !isInsideParquePlazaXZ(nx, nz) && isOnAsphaltRoadXZ(nx, nz, 0.15)) {
        const sw = projectToSidewalkXZ(nx, nz, side);
        const pull = Math.min(1, dt * 6.5);
        nx += (sw.x - nx) * pull;
        nz += (sw.z - nz) * pull;
        ped.sidewalkSide = sw.side;
      }
    }

    pushPointOutOfWorldInPlace(nx, nz, 0.45);
    const nLat = zToLat(_pushPtRes.z);
    const nLng = xToLng(_pushPtRes.x);
    ped.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
    ped.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
    ped.walkPhase += dt * (ped.speed * 4.2);

    if (ped.role === 'police' && player.wantedLevel > 0) {
      const dPlayer = haversineMeters(ped, player);
      if (dPlayer < 16) {
        player.wantedTimer = Math.max(player.wantedTimer, 18);
      }
    }
  }
}

export function resolveCollisions(
  vehicles: Vehicle[],
  player: PlayerState,
  peds: Pedestrian[],
  _dt: number,
  callbacks?: {
    onCrash?: (lat: number, lng: number, severity: number, involvesPlayer: boolean) => void;
    onPedHit?: (ped: Pedestrian, involvesPlayer: boolean) => void;
  },
  skipVehicleId?: string | null
): void {
  const playerOnFoot = player.vehicleId === null;
  let playerX = playerOnFoot ? lngToX(player.lng) : 0;
  let playerZ = playerOnFoot ? latToZ(player.lat) : 0;

  const vCount = vehicles.length;
  const pCount = peds.length;
  ensureVehBuffers(vCount);
  ensurePedBuffers(pCount);

  for (let i = 0; i < vCount; i++) {
    _vehXBuf[i] = lngToX(vehicles[i].lng);
    _vehZBuf[i] = latToZ(vehicles[i].lat);
  }
  for (let p = 0; p < pCount; p++) {
    _pedXBuf[p] = lngToX(peds[p].lng);
    _pedZBuf[p] = latToZ(peds[p].lat);
  }

  const bSouth = CALDAS_URBAN_BOUNDS.south;
  const bNorth = CALDAS_URBAN_BOUNDS.north;
  const bWest = CALDAS_URBAN_BOUNDS.west;
  const bEast = CALDAS_URBAN_BOUNDS.east;

  for (let i = 0; i < vCount; i++) {
    const a = vehicles[i];
    const ax = _vehXBuf[i];
    const az = _vehZBuf[i];

    // Solid vehicle vs on-foot player separation (prevents walking through parked or stopped cars)
    if (playerOnFoot && a.id !== skipVehicleId) {
      const dx = playerX - ax;
      const dz = playerZ - az;
      if (Math.abs(dx) < 6 && Math.abs(dz) < 6) {
        const fx = Math.cos(a.heading);
        const fz = Math.sin(a.heading);
        const rx = -fz;
        const rz = fx;
        const localF = dx * fx + dz * fz;
        const localR = dx * rx + dz * rz;
        const halfL = a.lengthM * 0.5 + 0.45;
        const halfW = a.widthM * 0.5 + 0.45;

        if (Math.abs(localF) < halfL && Math.abs(localR) < halfW) {
          const penF = halfL - Math.abs(localF);
          const penR = halfW - Math.abs(localR);
          let pushX = 0;
          let pushZ = 0;
          if (penR < penF) {
            const s = localR >= 0 ? 1 : -1;
            pushX = rx * s * penR;
            pushZ = rz * s * penR;
          } else {
            const s = localF >= 0 ? 1 : -1;
            pushX = fx * s * penF;
            pushZ = fz * s * penF;
          }
          pushPointOutOfWorldInPlace(playerX + pushX, playerZ + pushZ, 0.52);
          const nLat = zToLat(_pushPtRes.z);
          const nLng = xToLng(_pushPtRes.x);
          player.lat = nLat < bSouth ? bSouth : nLat > bNorth ? bNorth : nLat;
          player.lng = nLng < bWest ? bWest : nLng > bEast ? bEast : nLng;
          playerX = _pushPtRes.x;
          playerZ = _pushPtRes.z;

          // Only active pursuing police at real speed injure the player; polite civilian NPCs stop & honk
          if (a.kind === 'police' && player.wantedLevel > 0 && Math.abs(a.speed) > 8.0) {
            player.hp = Math.max(0, player.hp - 12);
            player.hitFlash = 1;
            a.speed *= 0.4;
            callbacks?.onCrash?.(player.lat, player.lng, 0.45, true);
          }
        }
      }
    }

    // Vehicle vs Vehicle
    for (let j = i + 1; j < vCount; j++) {
      const dx = _vehXBuf[j] - ax;
      if (dx > 6 || dx < -6) continue;
      const dz = _vehZBuf[j] - az;
      if (dz > 6 || dz < -6) continue;
      const b = vehicles[j];
      const minSep = (a.widthM + b.widthM) * 0.55 + 0.35;
      const distSq = dx * dx + dz * dz;

      if (distSq < minSep * minSep && distSq > 1e-6) {
        const dist = Math.sqrt(distSq);
        const nx = dx / dist;
        const nz = dz / dist;
        const overlap = minSep - dist;
        const totalMass = a.mass + b.mass;
        const ratioA = b.mass / totalMass;
        const ratioB = a.mass / totalMass;

        const nextAx = ax - nx * overlap * ratioA;
        const nextAz = az - nz * overlap * ratioA;
        const nextBx = _vehXBuf[j] + nx * overlap * ratioB;
        const nextBz = _vehZBuf[j] + nz * overlap * ratioB;
        a.lat = zToLat(nextAz);
        a.lng = xToLng(nextAx);
        b.lat = zToLat(nextBz);
        b.lng = xToLng(nextBx);
        _vehXBuf[i] = nextAx;
        _vehZBuf[i] = nextAz;
        _vehXBuf[j] = nextBx;
        _vehZBuf[j] = nextBz;

        const aFwdX = Math.cos(a.heading);
        const aFwdZ = Math.sin(a.heading);
        const aRightX = -aFwdZ;
        const aRightZ = aFwdX;
        const bFwdX = Math.cos(b.heading);
        const bFwdZ = Math.sin(b.heading);
        const bRightX = -bFwdZ;
        const bRightZ = bFwdX;

        const vAx = aFwdX * a.speed + aRightX * a.lateralSpeed;
        const vAz = aFwdZ * a.speed + aRightZ * a.lateralSpeed;
        const vBx = bFwdX * b.speed + bRightX * b.lateralSpeed;
        const vBz = bFwdZ * b.speed + bRightZ * b.lateralSpeed;

        const relVn = (vAx - vBx) * nx + (vAz - vBz) * nz;
        if (relVn > 0) {
          const restitution = 0.28;
          const jImp = ((1 + restitution) * relVn) / (1 / a.mass + 1 / b.mass);
          const postAx = vAx - (jImp / a.mass) * nx;
          const postAz = vAz - (jImp / a.mass) * nz;
          const postBx = vBx + (jImp / b.mass) * nx;
          const postBz = vBz + (jImp / b.mass) * nz;

          a.speed = postAx * aFwdX + postAz * aFwdZ;
          a.lateralSpeed = postAx * aRightX + postAz * aRightZ;
          b.speed = postBx * bFwdX + postBz * bFwdZ;
          b.lateralSpeed = postBx * bRightX + postBz * bRightZ;

          // Subtle PIT-maneuver angular deflection on glancing impacts
          const aTorque = (aFwdX * nz - aFwdZ * nx) * Math.min(0.28, (jImp / a.mass) * 0.015);
          const bTorque = -(bFwdX * nz - bFwdZ * nx) * Math.min(0.28, (jImp / b.mass) * 0.015);
          a.heading = normalizeAngle(a.heading + aTorque);
          b.heading = normalizeAngle(b.heading + bTorque);
        }

        const relSpeed = Math.max(0, relVn) + Math.abs(a.speed - b.speed) * 0.25;
        if (relSpeed > 7.5) {
          const sev = Math.min(1, relSpeed / 28);
          a.hp = Math.max(0, a.hp - sev * 16 * ratioA);
          b.hp = Math.max(0, b.hp - sev * 16 * ratioB);
          a.frontDamage = Math.min(1, a.frontDamage + sev * 0.3);
          b.sideDamage = Math.min(1, b.sideDamage + sev * 0.3);
          a.hitFlash = 1;
          b.hitFlash = 1;
          a.suspVel = (a.suspVel ?? 0) + 0.85 * sev * ratioA;
          b.suspVel = (b.suspVel ?? 0) + 0.85 * sev * ratioB;

          const involvesPlayer = a.occupiedBy === 'player' || b.occupiedBy === 'player';
          if (
            (a.occupiedBy === 'player' && b.kind === 'police') ||
            (b.occupiedBy === 'player' && a.kind === 'police')
          ) {
            player.wantedLevel = Math.min(6, Math.max(2, player.wantedLevel + 1));
            player.wantedTimer = 24;
            player.wantedEscaping = false;
            player.wantedEvadeProgress = 0;
          }

          callbacks?.onCrash?.((a.lat + b.lat) * 0.5, (a.lng + b.lng) * 0.5, sev, involvesPlayer);
        }
      }
    }

    // Moving vehicle vs Pedestrian
    if (Math.abs(a.speed) > 4.5) {
      const hitRad = Math.max(a.widthM, a.lengthM) * 0.45 + 0.5;
      const hitRadSq = hitRad * hitRad;
      for (let p = 0; p < pCount; p++) {
        const ped = peds[p];
        if (ped.state === 'ko') continue;
        const dx = _pedXBuf[p] - ax;
        if (dx > hitRad || dx < -hitRad) continue;
        const dz = _pedZBuf[p] - az;
        if (dz > hitRad || dz < -hitRad) continue;
        if (dx * dx + dz * dz < hitRadSq) {
          ped.state = 'ko';
          ped.koTimer = 6.5;
          ped.hitFlash = 1;
          const involvesPlayer = a.occupiedBy === 'player';
          if (involvesPlayer) {
            player.wantedLevel = Math.min(
              6,
              Math.max(1, player.wantedLevel + (ped.role === 'police' ? 2 : 1))
            );
            player.wantedTimer = 22;
            player.wantedEscaping = false;
            player.wantedEvadeProgress = 0;
          }
          callbacks?.onPedHit?.(ped, involvesPlayer);
        }
      }
    }
  }
}

export function findNearestStealableVehicle(
  lat: number,
  lng: number,
  vehicles: Vehicle[]
): Vehicle | null {
  let best: Vehicle | null = null;
  let bestDistSq = 6.2 * 6.2;
  const px = lngToX(lng);
  const pz = latToZ(lat);
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.hp <= 0 || v.occupiedBy === 'player') continue;
    const dx = lngToX(v.lng) - px;
    if (dx > 6.2 || dx < -6.2) continue;
    const dz = latToZ(v.lat) - pz;
    if (dz > 6.2 || dz < -6.2) continue;
    const dSq = dx * dx + dz * dz;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = v;
    }
  }
  return best;
}

export function hijackVehicle(
  player: PlayerState,
  vehicle: Vehicle,
  _peds: Pedestrian[],
  callbacks?: { onHijack?: (v: Vehicle, hadDriver: boolean) => void }
): boolean {
  if (vehicle.hp <= 0) return false;
  const hadDriver = vehicle.occupiedBy === 'npc';

  vehicle.occupiedBy = 'player';
  player.vehicleId = vehicle.id;
  player.lat = vehicle.lat;
  player.lng = vehicle.lng;
  player.heading = vehicle.heading;

  if (hadDriver) {
    const wantedBump = vehicle.kind === 'police' ? 2 : 1;
    player.wantedLevel = Math.min(6, Math.max(player.wantedLevel + wantedBump, 1));
    player.wantedTimer = 22;
    player.wantedEscaping = false;
    player.wantedEvadeProgress = 0;
  }
  if (vehicle.kind === 'police') {
    vehicle.sirenOn = true;
  }

  callbacks?.onHijack?.(vehicle, hadDriver);
  return true;
}

export function exitVehicle(player: PlayerState, vehicles: Vehicle[]): void {
  if (!player.vehicleId) return;
  const v = vehicles.find((item) => item.id === player.vehicleId);
  if (v) {
    v.occupiedBy = 'none';
    v.speed *= 0.35;
    if (v.kind !== 'moto') {
      v.doorOpenAngle = 1.05;
    }
    const vxz = latLngToMetersXZ(v.lat, v.lng);
    const sideAngle = v.heading - Math.PI / 2;
    const rawX = vxz.x + Math.cos(sideAngle) * 2.1;
    const rawZ = vxz.z + Math.sin(sideAngle) * 2.1;
    const safe = pushPointOutOfWorld(rawX, rawZ, 0.58);
    const exitLL = clampToBounds(metersXZToLatLng(safe.x, safe.z));
    player.lat = exitLL.lat;
    player.lng = exitLL.lng;
  }
  player.vehicleId = null;
  player.speed = 0;
}

export function stepWantedDecay(player: PlayerState, dt: number): void {
  if (player.wantedLevel <= 0) {
    player.wantedTimer = 0;
    player.wantedEscaping = false;
    player.wantedEvadeProgress = 0;
    player.bustedProgress = 0;
    return;
  }
  if (player.wantedTimer > 0) {
    player.wantedTimer = Math.max(0, player.wantedTimer - dt);
  }
}

export function stepPolicePursuitAndEscape(
  player: PlayerState,
  vehicles: Vehicle[],
  peds: Pedestrian[],
  dt: number
): { escaped: boolean } {
  if (player.wantedLevel <= 0) {
    return { escaped: false };
  }

  let closestPoliceDist = Infinity;
  for (const v of vehicles) {
    if (v.kind === 'police' && v.occupiedBy !== 'player' && v.hp > 0) {
      const d = haversineMeters(player, v);
      if (d < closestPoliceDist) closestPoliceDist = d;
    }
  }
  for (const p of peds) {
    if (p.role === 'police' && p.state !== 'ko') {
      const d = haversineMeters(player, p);
      if (d < closestPoliceDist) closestPoliceDist = d;
    }
  }

  if (closestPoliceDist < 11 && player.speed < 3.0) {
    player.bustedProgress = Math.min(1, player.bustedProgress + dt * 0.32);
    player.wantedEscaping = false;
    player.wantedEvadeProgress = 0;
  } else {
    player.bustedProgress = Math.max(0, player.bustedProgress - dt * 0.45);
  }

  if (closestPoliceDist > 115) {
    player.wantedEscaping = true;
    const evadeRate = Math.max(0.08, 0.24 - player.wantedLevel * 0.025);
    player.wantedEvadeProgress = Math.min(1, player.wantedEvadeProgress + dt * evadeRate);
    if (player.wantedEvadeProgress >= 1) {
      player.wantedLevel = 0;
      player.wantedEscaping = false;
      player.wantedEvadeProgress = 0;
      player.bustedProgress = 0;
      player.cash += 100;
      return { escaped: true };
    }
  } else {
    player.wantedEscaping = false;
    player.wantedEvadeProgress = Math.max(0, player.wantedEvadeProgress - dt * 0.25);
  }

  return { escaped: false };
}
