import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CALDAS_BUILDINGS,
  CALDAS_CENTER,
  CALDAS_KIOSCO_XZ,
  CALDAS_OFFLINE_PLACES,
  CALDAS_ROAD_NODES,
  CALDAS_ROAD_SEGMENTS,
  CALDAS_STATIC_COLLIDERS,
  CALDAS_URBAN_BOUNDS,
  elevationMetersAtXZ,
  findNearestRoadNodeXZ,
  findShortestRoadPath,
  getRoadNameAtXZ,
  getRoadNodeById,
  getSectorName,
  groundHeightAtXZ,
  haversineMeters,
  isInsideParquePlazaXZ,
  isOnAsphaltRoadXZ,
  latLngToMetersXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
} from './geo.ts';
import {
  startHijackSequence,
  stepHijackSequence,
} from './hijack.ts';
import {
  activateMission,
  buildMissionsFromAnchors,
  findNearestAvailableMission,
  stepActiveMission,
} from './missions.ts';
import {
  exitVehicle,
  findNearestStealableVehicle,
  hijackVehicle,
  pushPointOutOfWorld,
  resolveCollisions,
  stepPedestrians,
  stepPlayerOnFoot,
  stepPolicePursuitAndEscape,
  stepTrafficAI,
  stepVehiclePhysics,
} from './physics.ts';
import {
  CALDAS_SIGNALIZED_NODES,
  getSignalStateAt,
  mustStopForSignal,
} from './trafficSignals.ts';
import type { InputSnapshot } from './types.ts';
import {
  createInitialWeather,
  cycleWeather,
  getWeatherModifiers,
  stepWeather,
} from './weather.ts';
import { createChaseCameraState, stepChaseCamera } from './camera.ts';
import {
  applyRadialDeadzone,
  createGamepadEdgeTracker,
  decodeGamepad,
  detectGamepadProfile,
  getGamepadLabels,
  stepGamepadEdges,
  type GamepadLike,
} from './gamepad.ts';
import {
  createInitialPedestrians,
  createInitialPlayer,
  createInitialVehicles,
} from './worldInit.ts';
import {
  computeEffectiveBudgets,
  getPresetSettings,
  sanitizeGraphicsSettings,
} from './graphicsSettings.ts';
import { syncWorldPopulationBubble } from './populationStreaming.ts';

test('geo: latLng <-> metersXZ round-trips cleanly and keeps Parque Principal flat', () => {
  const sample = { lat: 6.0935, lng: -75.6321 };
  const xz = latLngToMetersXZ(sample.lat, sample.lng);
  const back = metersXZToLatLng(xz.x, xz.z);
  assert.ok(Math.abs(back.lat - sample.lat) < 1e-7);
  assert.ok(Math.abs(back.lng - sample.lng) < 1e-7);

  assert.equal(groundHeightAtXZ(0, 0), 0);
  assert.equal(elevationMetersAtXZ(0, 0), 1753);
  assert.ok(groundHeightAtXZ(-420, 0) > 2.5, 'Cristo Rey mid-slope rises above center');
  assert.ok(groundHeightAtXZ(-560, 0) > 6, 'Cristo Rey upper ridge rises prominently above center');
});

test('geo: 1:1 real Caldas dataset has >1500 polygon buildings, connected street graph, and real POIs', () => {
  assert.ok(
    CALDAS_BUILDINGS.length >= 1500,
    `Expected >= 1500 real Caldas polygon buildings, got ${CALDAS_BUILDINGS.length}`
  );
  assert.ok(
    CALDAS_ROAD_SEGMENTS.length >= 400,
    `Expected >= 400 real Caldas road segments, got ${CALDAS_ROAD_SEGMENTS.length}`
  );
  assert.ok(
    CALDAS_ROAD_NODES.length >= 250,
    `Expected >= 250 connected drivable road nodes, got ${CALDAS_ROAD_NODES.length}`
  );
  assert.ok(
    CALDAS_OFFLINE_PLACES.length >= 40,
    `Expected >= 40 real offline Caldas POIs, got ${CALDAS_OFFLINE_PLACES.length}`
  );
  assert.ok(
    CALDAS_STATIC_COLLIDERS.length > CALDAS_BUILDINGS.length,
    'Static colliders must include real polygon buildings + Parque Principal landmarks'
  );
  assert.ok(
    CALDAS_STATIC_COLLIDERS.some((c) => c.kind === 'poly'),
    'Buildings must use exact 2D polygon colliders'
  );
});

test('geo: sector labels are concise without redundant Caldas/Antioquia or coordinates', () => {
  const centerLabel = getSectorName(CALDAS_CENTER.lat, CALDAS_CENTER.lng);
  assert.equal(centerLabel, 'Parque Principal');
  const samplePoints = [
    { lat: 6.0928, lng: -75.6355 },
    { lat: 6.0975, lng: -75.634 },
    { lat: 6.086, lng: -75.635 },
    { lat: 6.0918, lng: -75.6395 },
    { lat: 6.0918, lng: -75.631 },
  ];
  for (const pt of samplePoints) {
    const name = getSectorName(pt.lat, pt.lng);
    assert.ok(!/caldas|antioquia|°|·/i.test(name), `Sector name "${name}" must stay concise`);
  }
});

test('geo: 1:1 real Caldas street names and landmark polygons match Caldas geography', () => {
  const northStreet = getRoadNameAtXZ(0, -36);
  const southStreet = getRoadNameAtXZ(0, 38);
  const eastStreet = getRoadNameAtXZ(40, 0);
  assert.ok(
    /129/i.test(northStreet),
    `Expected Calle 129 Sur north of Parque Principal, got "${northStreet}"`
  );
  assert.ok(
    /130/i.test(southStreet),
    `Expected Calle 130 Sur south of Parque Principal, got "${southStreet}"`
  );
  assert.ok(
    /49|50/i.test(eastStreet),
    `Expected Carrera 49/50 east of Parque Principal, got "${eastStreet}"`
  );

  const catedral = CALDAS_BUILDINGS.find((b) => b.id === 'bldg-catedral');
  assert.ok(catedral, 'Real Catedral Nuestra Señora de las Mercedes polygon must exist');
  assert.ok(catedral.x < -40, 'Catedral must sit on the west side of Parque Principal');
  assert.ok(catedral.polygon && catedral.polygon.length >= 4, 'Catedral must have exact polygon vertices');
});

test('trafficSignals: real Caldas intersections cycle NS/EW phases and stop red-light traffic', () => {
  assert.ok(CALDAS_SIGNALIZED_NODES.length >= 8);
  const firstNode = CALDAS_SIGNALIZED_NODES[0].nodeId;
  const s0 = getSignalStateAt(firstNode, 1.0);
  const sMid = getSignalStateAt(firstNode, 16.0);
  assert.notEqual(s0.ns, sMid.ns, 'Signal phase should alternate between NS green and red');
  assert.equal(mustStopForSignal(firstNode, 0, 10, 1.0), s0.ns !== 'green');
  assert.equal(mustStopForSignal(firstNode, 10, 0, 1.0), s0.ew !== 'green');
});

test('physics: exact polygon and landmark colliders block player from entering Kiosco and Catedral', () => {
  const pushedKiosk = pushPointOutOfWorld(CALDAS_KIOSCO_XZ.x + 1.0, CALDAS_KIOSCO_XZ.z, 0.58);
  assert.equal(pushedKiosk.hit, true);
  assert.ok(
    Math.hypot(pushedKiosk.x - CALDAS_KIOSCO_XZ.x, pushedKiosk.z - CALDAS_KIOSCO_XZ.z) >= 5.5,
    'Player must be pushed outside Kiosco podium'
  );

  const catedral = CALDAS_BUILDINGS.find((b) => b.id === 'bldg-catedral');
  assert.ok(catedral);
  const pushedCat = pushPointOutOfWorld(catedral.x, catedral.z, 0.58);
  assert.equal(pushedCat.hit, true, 'Exact polygon collider must block Catedral interior');
});

test('physics: NPC vehicle stops politely and honks instead of running over stationary player', () => {
  const player = createInitialPlayer();
  const vehicles = createInitialVehicles();
  const peds = createInitialPedestrians();

  // Pick a real connected road edge with >= 25m straight run
  let fromNode = CALDAS_ROAD_NODES[0];
  let toNode = getRoadNodeById(fromNode.neighbors[0])!;
  for (const n of CALDAS_ROAD_NODES) {
    for (const nbId of n.neighbors) {
      const nb = getRoadNodeById(nbId);
      if (nb && haversineMeters(n, nb) >= 28) {
        fromNode = n;
        toNode = nb;
        break;
      }
    }
    if (haversineMeters(fromNode, toNode) >= 28) break;
  }

  const fx = lngToX(fromNode.lng);
  const fz = latToZ(fromNode.lat);
  const tx = lngToX(toNode.lng);
  const tz = latToZ(toNode.lat);
  const dx = tx - fx;
  const dz = tz - fz;
  const edgeLen = Math.hypot(dx, dz);
  const ux = dx / edgeLen;
  const uz = dz / edgeLen;

  // Place NPC at start of edge heading toward toNode, and player standing 15m ahead along the exact road
  const playerLL = metersXZToLatLng(fx + ux * 15, fz + uz * 15);
  player.lat = playerLL.lat;
  player.lng = playerLL.lng;
  player.hp = 100;

  const npcTaxi = vehicles.find((v) => v.occupiedBy === 'npc' && v.kind !== 'police');
  assert.ok(npcTaxi);
  npcTaxi.lat = fromNode.lat;
  npcTaxi.lng = fromNode.lng;
  npcTaxi.heading = Math.atan2(uz, ux);
  npcTaxi.speed = 11;
  npcTaxi.aiTargetNodeId = toNode.id;

  let honkCount = 0;
  for (let i = 0; i < 90; i++) {
    stepTrafficAI([npcTaxi], player, 1.0, 0.05, 5.0, {
      onNpcHonk: () => {
        honkCount += 1;
      },
    });
    resolveCollisions([npcTaxi], player, peds, 0.05);
  }

  assert.equal(player.hp, 100, 'Polite NPC must never injure stationary player');
  assert.ok(npcTaxi.speed < 0.8, `Expected NPC to brake to a stop, got speed=${npcTaxi.speed}`);
  assert.ok(honkCount >= 1, 'Stopped NPC should honk at player blocking the street');
});

test('geo: A* shortest road path connects Parque Principal to Estadio Municipal across real streets', () => {
  const estadioNode = findNearestRoadNodeXZ(360, 290, 1);
  assert.ok(estadioNode);
  const path = findShortestRoadPath(CALDAS_CENTER, estadioNode);
  assert.ok(path.length >= 6, `Expected multi-segment real street path, got ${path.length} points`);
  assert.ok(haversineMeters(path[path.length - 1], estadioNode) < 2);
});

test('physics: player walks on foot, enters vehicle, drives, and exits safely', () => {
  const player = createInitialPlayer();
  const vehicles = createInitialVehicles();
  const peds = createInitialPedestrians();

  const walkInput: InputSnapshot = {
    up: true,
    down: false,
    left: false,
    right: false,
    sprintOrBrake: true,
    interactJustPressed: false,
    honkJustPressed: false,
    missionJustPressed: false,
  };

  const startPos = { lat: player.lat, lng: player.lng };
  for (let i = 0; i < 20; i++) {
    stepPlayerOnFoot(player, walkInput, 0.05, CALDAS_URBAN_BOUNDS, -Math.PI / 2);
  }
  assert.ok(haversineMeters(startPos, player) > 3.5);
  assert.ok(player.stamina < 100);

  const heroTaxi = vehicles.find((v) => v.id === 'veh-hero-taxi');
  assert.ok(heroTaxi);
  player.lat = heroTaxi.lat;
  player.lng = heroTaxi.lng;

  const nearest = findNearestStealableVehicle(player.lat, player.lng, vehicles);
  assert.equal(nearest?.id, heroTaxi.id);

  const boarded = hijackVehicle(player, heroTaxi, peds);
  assert.equal(boarded, true);
  assert.equal(player.vehicleId, heroTaxi.id);
  assert.equal(heroTaxi.occupiedBy, 'player');

  const beforeDrive = { lat: heroTaxi.lat, lng: heroTaxi.lng };
  for (let i = 0; i < 40; i++) {
    stepVehiclePhysics(
      heroTaxi,
      1,
      0.2,
      false,
      1,
      0.05,
      CALDAS_URBAN_BOUNDS
    );
  }
  assert.ok(heroTaxi.speed > 10);
  assert.ok(haversineMeters(beforeDrive, heroTaxi) > 8);

  exitVehicle(player, vehicles);
  assert.equal(player.vehicleId, null);
  assert.equal(heroTaxi.occupiedBy, 'none');
});

test('physics: police escape clears wanted stars and awards bonus cash', () => {
  const player = createInitialPlayer();
  player.wantedLevel = 2;
  player.cash = 250;

  // Move all police far away (> 200m)
  const vehicles = createInitialVehicles().map((v) =>
    v.kind === 'police' ? { ...v, lat: 6.101, lng: -75.644 } : v
  );
  const peds = createInitialPedestrians().map((p) =>
    p.role === 'police' ? { ...p, lat: 6.101, lng: -75.644 } : p
  );

  let escaped = false;
  for (let i = 0; i < 120; i++) {
    const res = stepPolicePursuitAndEscape(player, vehicles, peds, 0.1);
    if (res.escaped) {
      escaped = true;
      break;
    }
  }
  assert.equal(escaped, true);
  assert.equal(player.wantedLevel, 0);
  assert.equal(player.cash, 350);
});

test('missions: activates nearest mission and awards cash on reaching target', () => {
  const player = createInitialPlayer();
  const missions = buildMissionsFromAnchors(CALDAS_OFFLINE_PLACES);
  assert.ok(missions.length >= 5);

  const first = missions[0];
  player.lat = first.pickupLat;
  player.lng = first.pickupLng;
  const near = findNearestAvailableMission(player, missions);
  assert.equal(near?.id, first.id);

  const route = findShortestRoadPath(player, {
    lat: first.targetLat,
    lng: first.targetLng,
  });
  activateMission(first, missions, route);
  assert.equal(first.status, 'active');

  player.lat = first.targetLat;
  player.lng = first.targetLng;
  const result = stepActiveMission(missions, player, 0.1);
  assert.equal(result.completedMission?.id, first.id);
  assert.equal(first.status, 'completed');
  assert.equal(player.cash, 250 + first.rewardCash);
});

test('weather: cycles states, transitions smoothly, and triggers thunder in storm', () => {
  let weather = createInitialWeather();
  assert.equal(weather.current, 'clear');

  weather = cycleWeather(weather);
  assert.equal(weather.next, 'rain');
  for (let i = 0; i < 60; i++) {
    stepWeather(weather, 0.1);
  }
  assert.equal(weather.current, 'rain');
  const rainMods = getWeatherModifiers(weather);
  assert.equal(rainMods.headlightsOn, true);
  assert.ok(rainMods.gripMultiplier < 1);

  weather = cycleWeather(weather);
  assert.equal(weather.next, 'storm');
  weather.nextLightningDelay = 0.05;
  const stormStep = stepWeather(weather, 0.1);
  assert.equal(stormStep.thunderTriggered, true);
});

test('camera: high-speed driving stays smooth without backward snap pulses under erratic frame times', () => {
  const cam = createChaseCameraState(0);
  const frameDeltas = [0.016, 0.016, 0.048, 0.016, 0.033, 0.016, 0.05, 0.016, 0.016, 0.042];
  let x = 0;
  let prevDist = 0;

  // Warm up camera at cruising speed 40 m/s (144 km/h)
  for (let i = 0; i < 60; i++) {
    x += 40 * 0.016;
    const out = stepChaseCamera(cam, {
      targetX: x,
      targetY: 0,
      targetZ: 0,
      heading: 0,
      speed: 40,
      lateralSpeed: 0,
      inVehicle: true,
      isMoto: false,
      preset: 'chase',
      userOrbitOffset: 0,
      cameraPitch: 0.24,
      draggingLook: false,
      trauma: 0,
      timeSec: i * 0.016,
      dt: 0.016,
      groundHeightFn: () => 0,
    });
    prevDist = Math.hypot(x - out.camX, out.camZ);
  }

  // Now inject erratic 16ms..50ms frame spikes while travelling 40 m/s
  for (let i = 0; i < frameDeltas.length; i++) {
    const dt = frameDeltas[i];
    x += 40 * dt;
    const out = stepChaseCamera(cam, {
      targetX: x,
      targetY: 0,
      targetZ: 0,
      heading: 0,
      speed: 40,
      lateralSpeed: 0,
      inVehicle: true,
      isMoto: false,
      preset: 'chase',
      userOrbitOffset: 0,
      cameraPitch: 0.24,
      draggingLook: false,
      trauma: 0,
      timeSec: 1 + i * 0.03,
      dt,
      groundHeightFn: () => 0,
    });
    const dist = Math.hypot(x - out.camX, out.camZ);
    assert.ok(
      Math.abs(dist - prevDist) < 0.08,
      `Camera distance pulsed by ${Math.abs(dist - prevDist).toFixed(3)}m on erratic dt=${dt}`
    );
    prevDist = dist;
  }
});

test('physics: GTA brake-before-reverse, 5-speed gearbox, and handbrake drift inertia', () => {
  const vehicles = createInitialVehicles();
  const taxi = vehicles.find((v) => v.id === 'veh-hero-taxi');
  assert.ok(taxi);

  // Place taxi on open straight stretch of Calle 129 Sur (z = -36) facing east (0)
  const openRoad = metersXZToLatLng(0, -36);
  taxi.lat = openRoad.lat;
  taxi.lng = openRoad.lng;
  taxi.heading = 0;
  taxi.speed = 18;
  taxi.lateralSpeed = 0;

  // Pressing S at speed engages service brakes first instead of instant reverse
  stepVehiclePhysics(taxi, -1, 0, false, 1, 0.05, CALDAS_URBAN_BOUNDS);
  assert.equal(taxi.braking, true);
  assert.equal(taxi.reversing, false);
  assert.ok(taxi.speed > 0 && taxi.speed < 18, 'Vehicle should decelerate smoothly under braking');

  // Braking all the way to zero then engages reverse
  for (let i = 0; i < 60; i++) {
    stepVehiclePhysics(taxi, -1, 0, false, 1, 0.05, CALDAS_URBAN_BOUNDS);
  }
  assert.equal(taxi.reversing, true);
  assert.equal(taxi.gear, 0);
  assert.ok(taxi.speed < -2, 'Continued reverse input after stop accelerates backward');

  // Handbrake while turning at speed creates lateral drift velocity and skid events
  taxi.lat = openRoad.lat;
  taxi.lng = openRoad.lng;
  taxi.speed = 20;
  taxi.lateralSpeed = 0;
  taxi.heading = 0;
  let skidCalls = 0;
  for (let i = 0; i < 12; i++) {
    stepVehiclePhysics(
      taxi,
      0,
      1,
      true,
      1,
      0.03,
      CALDAS_URBAN_BOUNDS,
      () => {
        skidCalls += 1;
      }
    );
  }
  assert.equal(taxi.handbraking, true);
  assert.ok(Math.abs(taxi.lateralSpeed) > 1.5, 'Handbrake turn must induce real lateral slip');
  assert.ok((taxi.rollAngle ?? 0) !== 0, 'Cornering must roll chassis suspension');
  assert.ok(skidCalls >= 1, 'Drifting with handbrake must emit tire skid events');
});

test('physics: on-foot jump arc lifts player and lands cleanly', () => {
  const player = createInitialPlayer();
  let jumped = 0;
  let landed = 0;

  const jumpInput: InputSnapshot = {
    up: true,
    down: false,
    left: false,
    right: false,
    sprintOrBrake: false,
    sprint: true,
    jumpJustPressed: true,
    interactJustPressed: false,
    honkJustPressed: false,
    missionJustPressed: false,
  };

  stepPlayerOnFoot(player, jumpInput, 0.04, CALDAS_URBAN_BOUNDS, 0, {
    onJump: () => {
      jumped += 1;
    },
    onLand: () => {
      landed += 1;
    },
  });
  assert.equal(jumped, 1);
  assert.ok((player.verticalY ?? 0) > 0.1, 'Jump should lift player off ground');

  const airInput: InputSnapshot = { ...jumpInput, jumpJustPressed: false };
  for (let i = 0; i < 40; i++) {
    stepPlayerOnFoot(player, airInput, 0.04, CALDAS_URBAN_BOUNDS, 0, {
      onLand: () => {
        landed += 1;
      },
    });
  }
  assert.equal(landed, 1, 'Player should trigger landing callback once back on ground');
  assert.equal(player.verticalY, 0);
});

test('physics: mass-based vehicle-vs-vehicle collision transfers momentum', () => {
  const vehicles = createInitialVehicles();
  const chiva = vehicles.find((v) => v.kind === 'chiva');
  const moto = vehicles.find((v) => v.kind === 'moto');
  assert.ok(chiva && moto);

  const player = createInitialPlayer();
  const peds = createInitialPedestrians();

  // Place chiva moving east at 16 m/s overlapping stationary moto within contact radius
  const chivaPos = metersXZToLatLng(0, -36);
  chiva.lat = chivaPos.lat;
  chiva.lng = chivaPos.lng;
  chiva.heading = 0;
  chiva.speed = 16;

  const motoPos = metersXZToLatLng(1.75, -36);
  moto.lat = motoPos.lat;
  moto.lng = motoPos.lng;
  moto.heading = 0;
  moto.speed = 0;

  resolveCollisions([chiva, moto], player, peds, 0.03);
  assert.ok(moto.speed > 8, `Light moto should gain strong forward impulse from heavy chiva, got ${moto.speed}`);
  assert.ok(chiva.speed < 16 && chiva.speed > 10, 'Heavy chiva should retain most of its momentum');
});

test('camera: spring-arm pulls inside building obstruction and honors orbit idle grace', () => {
  const catedral = CALDAS_BUILDINGS.find((b) => b.id === 'bldg-catedral');
  assert.ok(catedral);

  // Place target just outside Catedral's east wall looking east so camera behind it intersects Catedral
  const cam = createChaseCameraState(0);
  const startX = catedral.x + catedral.width * 0.5 + 1.4;
  let pulledDist = 999;

  for (let i = 0; i < 35; i++) {
    const out = stepChaseCamera(cam, {
      targetX: startX,
      targetY: 0,
      targetZ: catedral.z,
      heading: 0,
      speed: 0,
      lateralSpeed: 0,
      inVehicle: true,
      isMoto: false,
      preset: 'chase',
      userOrbitOffset: 0,
      cameraPitch: 0.24,
      zoomOffset: 0,
      lookBehind: false,
      orbitIdleTime: 2.0,
      draggingLook: false,
      trauma: 0,
      timeSec: i * 0.02,
      dt: 0.02,
      groundHeightFn: () => 0,
    });
    pulledDist = Math.hypot(startX - out.camX, catedral.z - out.camZ);
  }
  assert.ok(
    pulledDist < 5.5,
    `Spring-arm should pull camera closer than nominal ~7.1m when Catedral blocks view, got ${pulledDist.toFixed(2)}m`
  );

  // Orbit offset stays put during the 1.35s grace period and recenters smoothly afterward
  const camOrbit = createChaseCameraState(0);
  const duringGrace = stepChaseCamera(camOrbit, {
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    heading: 0,
    speed: 12,
    lateralSpeed: 0,
    inVehicle: true,
    isMoto: false,
    preset: 'chase',
    userOrbitOffset: 0.8,
    cameraPitch: 0.24,
    orbitIdleTime: 0.5,
    draggingLook: false,
    trauma: 0,
    timeSec: 0.1,
    dt: 0.05,
    groundHeightFn: () => 0,
    disableWallCollision: true,
  });
  assert.equal(duringGrace.nextUserOrbitOffset, 0.8);

  const afterGrace = stepChaseCamera(camOrbit, {
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    heading: 0,
    speed: 12,
    lateralSpeed: 0,
    inVehicle: true,
    isMoto: false,
    preset: 'chase',
    userOrbitOffset: 0.8,
    cameraPitch: 0.24,
    orbitIdleTime: 2.2,
    draggingLook: false,
    trauma: 0,
    timeSec: 2.3,
    dt: 0.1,
    groundHeightFn: () => 0,
    disableWallCollision: true,
  });
  assert.ok(afterGrace.nextUserOrbitOffset < 0.8);
});

function makeMockGamepad(overrides: Partial<GamepadLike> = {}): GamepadLike {
  const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  return {
    id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 02fd)',
    index: 0,
    connected: true,
    mapping: 'standard',
    axes: [0, 0, 0, 0],
    buttons,
    ...overrides,
  };
}

test('gamepad: detects Xbox, PlayStation, and Nintendo Switch Pro profiles with accurate button labels', () => {
  assert.equal(detectGamepadProfile('Xbox Wireless Controller (Vendor: 045e Product: 02fd)'), 'xbox');
  assert.equal(detectGamepadProfile('DualSense Wireless Controller (Vendor: 054c Product: 0ce6)'), 'playstation');
  assert.equal(detectGamepadProfile('Nintendo Switch Pro Controller (Vendor: 057e Product: 2009)'), 'switch');
  assert.equal(detectGamepadProfile('USB Generic Gamepad'), 'generic');

  const xbox = getGamepadLabels('xbox');
  assert.equal(xbox.board, 'Y');
  assert.equal(xbox.throttle, 'RT');

  const ps = getGamepadLabels('playstation');
  assert.equal(ps.board, '△');
  assert.equal(ps.jumpOrHandbrake, '✕');
  assert.equal(ps.throttle, 'R2');

  const sw = getGamepadLabels('switch');
  assert.equal(sw.board, 'X');
  assert.equal(sw.jumpOrHandbrake, 'B');
  assert.equal(sw.mission, 'A');
  assert.equal(sw.throttle, 'ZR');
  assert.equal(sw.pause, '+');
});

test('gamepad: radial deadzone filters stick drift and rescales outer range smoothly', () => {
  assert.deepEqual(applyRadialDeadzone(0.08, -0.09, 0.16), { x: 0, y: 0 });
  const mid = applyRadialDeadzone(0.58, 0, 0.16);
  assert.ok(Math.abs(mid.x - 0.5) < 0.01, `Expected scaled 0.5, got ${mid.x}`);
  const full = applyRadialDeadzone(1, 0, 0.16);
  assert.ok(Math.abs(full.x - 1) < 1e-6);
});

test('gamepad: decodes analog triggers, Switch Pro HID axes[5]/axes[9] fallbacks, and rising-edge buttons', () => {
  const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  buttons[6] = { pressed: false, value: 0.53 }; // ZL
  buttons[7] = { pressed: true, value: 0.85 }; // ZR
  buttons[3] = { pressed: true, value: 1 }; // Switch X (board vehicle)

  const switchNonStd = makeMockGamepad({
    id: 'Nintendo Switch Pro Controller (Vendor: 057e Product: 2009)',
    mapping: '',
    // axes[3] near zero while axes[5] carries right-stick Y; axes[9] = -1.0 encodes D-pad Up
    axes: [0.5, -0.5, 0.6, 0, 0, -0.75, 0, 0, 0, -1.0],
    buttons,
  });

  const readout = decodeGamepad(switchNonStd);
  assert.equal(readout.connected, true);
  assert.equal(readout.profile, 'switch');
  assert.equal(readout.displayName, 'Switch Pro');
  assert.ok(readout.throttle > 0.75, 'Analog ZR trigger must map smoothly');
  assert.ok(readout.brake > 0.45 && readout.brake < 0.6, 'Analog ZL trigger must rescale deadzone');
  assert.ok(readout.lookY < -0.3, 'Non-standard Switch Pro right-stick Y on axis 5 must decode');
  assert.equal(readout.buttons.dpadUp, true, 'HID hat axis[9]=-1.0 must map to D-Pad Up');
  assert.equal(readout.buttons.boardVehicle, true);

  const tracker = createGamepadEdgeTracker();
  const edge1 = stepGamepadEdges(tracker, readout);
  assert.equal(edge1.boardVehicle, true);
  assert.equal(edge1.dpadUp, true);

  // Holding the same buttons on frame 2 must not re-fire rising edges
  const edge2 = stepGamepadEdges(tracker, readout);
  assert.equal(edge2.boardVehicle, false);
  assert.equal(edge2.dpadUp, false);
});

test('physics: analog stick fractional magnitude scales walking speed below full walk', () => {
  const slowPlayer = createInitialPlayer();
  const fastPlayer = createInitialPlayer();

  const slowInput: InputSnapshot = {
    up: false,
    down: false,
    left: false,
    right: false,
    analogMoveX: 0,
    analogMoveY: -0.35,
    sprintOrBrake: false,
    interactJustPressed: false,
    honkJustPressed: false,
    missionJustPressed: false,
  };
  const fastInput: InputSnapshot = {
    ...slowInput,
    analogMoveY: -1.0,
  };

  for (let i = 0; i < 20; i++) {
    stepPlayerOnFoot(slowPlayer, slowInput, 0.05, CALDAS_URBAN_BOUNDS, -Math.PI / 2);
    stepPlayerOnFoot(fastPlayer, fastInput, 0.05, CALDAS_URBAN_BOUNDS, -Math.PI / 2);
  }

  assert.ok(slowPlayer.speed > 0.8 && slowPlayer.speed < 2.2, `Expected gentle walk speed, got ${slowPlayer.speed}`);
  assert.ok(fastPlayer.speed > slowPlayer.speed * 2, 'Full stick deflection should walk significantly faster');
});

test('graphicsSettings: presets, sanitization, and LOD/fog/density budgets scale coherently', () => {
  const low = getPresetSettings('low');
  const ultra = getPresetSettings('ultra');
  assert.ok(low.viewDistanceM < ultra.viewDistanceM);
  assert.equal(low.shadows, 'off');
  assert.equal(ultra.shadows, 'high');

  const lowBudgets = computeEffectiveBudgets(low);
  const ultraBudgets = computeEffectiveBudgets(ultra);
  assert.equal(lowBudgets.shadowMapSize, 0);
  assert.equal(ultraBudgets.shadowMapSize, 2048);
  assert.ok(lowBudgets.buildingLod0DistM < ultraBudgets.buildingLod0DistM);
  assert.ok(lowBudgets.fogScale > ultraBudgets.fogScale, 'Shorter view distance increases fog density so culling blends cleanly');
  assert.ok(lowBudgets.npcVehicleTarget < ultraBudgets.npcVehicleTarget);
  assert.ok(lowBudgets.pedTarget < ultraBudgets.pedTarget);

  const clamped = sanitizeGraphicsSettings(
    { viewDistanceM: 9999, resolutionScale: 0.99, fpsCap: 144 as unknown as 60 },
    low
  );
  assert.equal(clamped.viewDistanceM, 950);
  assert.equal(clamped.resolutionScale, 1.0);
  assert.equal(clamped.fpsCap, low.fpsCap);
});

test('populationStreaming: recycles far NPCs/vehicles around player, preserves hero cars, and scales with density', () => {
  const player = createInitialPlayer();
  const vehicles = createInitialVehicles();
  const peds = createInitialPedestrians();

  // Move player 450m east near edge of town
  const eastSpot = metersXZToLatLng(420, 0);
  player.lat = eastSpot.lat;
  player.lng = eastSpot.lng;

  const counter = { vehicle: 1, ped: 1 };
  const highBudgets = computeEffectiveBudgets(getPresetSettings('high'));
  const res = syncWorldPopulationBubble(
    player,
    vehicles,
    peds,
    {
      targetNpcVehicles: highBudgets.npcVehicleTarget,
      targetPeds: highBudgets.pedTarget,
      vehicleDespawnDistM: highBudgets.vehicleDespawnDistM,
      vehicleSpawnMinM: highBudgets.vehicleSpawnMinM,
      vehicleSpawnMaxM: highBudgets.vehicleSpawnMaxM,
      pedDespawnDistM: highBudgets.pedDespawnDistM,
      pedSpawnMinM: highBudgets.pedSpawnMinM,
      pedSpawnMaxM: highBudgets.pedSpawnMaxM,
    },
    counter
  );
  assert.ok(res.recycledVehicles > 0 || res.recycledPeds > 0, 'Moving far should stream actors into bubble');

  // Hero vehicles parked at Parque Principal must stay untouched
  const heroTaxi = vehicles.find((v) => v.id === 'veh-hero-taxi');
  assert.ok(heroTaxi && haversineMeters(heroTaxi, CALDAS_CENTER) < 60);

  // Ambient vehicles must now exist within the new player bubble
  const nearAmbient = vehicles.filter(
    (v) => v.occupiedBy === 'npc' && haversineMeters(v, player) <= highBudgets.vehicleDespawnDistM + 10
  );
  assert.ok(nearAmbient.length >= 6, `Expected streamed vehicles near player, got ${nearAmbient.length}`);

  // Lowering to low density shrinks population gracefully
  const lowBudgets = computeEffectiveBudgets(getPresetSettings('low'));
  syncWorldPopulationBubble(
    player,
    vehicles,
    peds,
    {
      targetNpcVehicles: lowBudgets.npcVehicleTarget,
      targetPeds: lowBudgets.pedTarget,
      vehicleDespawnDistM: lowBudgets.vehicleDespawnDistM,
      vehicleSpawnMinM: lowBudgets.vehicleSpawnMinM,
      vehicleSpawnMaxM: lowBudgets.vehicleSpawnMaxM,
      pedDespawnDistM: lowBudgets.pedDespawnDistM,
      pedSpawnMinM: lowBudgets.pedSpawnMinM,
      pedSpawnMaxM: lowBudgets.pedSpawnMaxM,
    },
    counter
  );
  assert.ok(peds.length <= lowBudgets.pedTarget + 1);
});

test('pedestrians: spawn and walk on sidewalks or inside Parque plaza rather than asphalt lanes', () => {
  const player = createInitialPlayer();
  const vehicles = createInitialVehicles();
  const peds = createInitialPedestrians();

  // Move player to sample street streaming bubble too
  const roadSpot = metersXZToLatLng(120, -40);
  player.lat = roadSpot.lat;
  player.lng = roadSpot.lng;
  const highBudgets = computeEffectiveBudgets(getPresetSettings('high'));
  syncWorldPopulationBubble(
    player,
    vehicles,
    peds,
    {
      targetNpcVehicles: highBudgets.npcVehicleTarget,
      targetPeds: highBudgets.pedTarget,
      vehicleDespawnDistM: highBudgets.vehicleDespawnDistM,
      vehicleSpawnMinM: highBudgets.vehicleSpawnMinM,
      vehicleSpawnMaxM: highBudgets.vehicleSpawnMaxM,
      pedDespawnDistM: highBudgets.pedDespawnDistM,
      pedSpawnMinM: highBudgets.pedSpawnMinM,
      pedSpawnMaxM: highBudgets.pedSpawnMaxM,
    },
    { vehicle: 10, ped: 10 }
  );

  // Check spawned street/plaza pedestrians sit off drivable road centerlines
  let onRoadCount = 0;
  for (const ped of peds) {
    const px = lngToX(ped.lng);
    const pz = latToZ(ped.lat);
    if (!isInsideParquePlazaXZ(px, pz) && isOnAsphaltRoadXZ(px, pz, 0.05)) {
      onRoadCount++;
    }
  }
  assert.equal(onRoadCount, 0, `Expected 0 initial/streamed pedestrians on asphalt, found ${onRoadCount}`);

  // Step pedestrians for 3 seconds along sidewalks (vehicles far away so nobody panics into traffic)
  const calmVehicles = vehicles.map((v) => ({ ...v, speed: 0 }));
  for (let i = 0; i < 60; i++) {
    stepPedestrians(peds, player, calmVehicles, 0.05);
  }
  let postWalkOnRoad = 0;
  for (const ped of peds) {
    if (ped.state !== 'walk') continue;
    const px = lngToX(ped.lng);
    const pz = latToZ(ped.lat);
    if (!isInsideParquePlazaXZ(px, pz) && isOnAsphaltRoadXZ(px, pz, 0.05)) {
      postWalkOnRoad++;
    }
  }
  assert.ok(
    postWalkOnRoad <= Math.max(2, Math.floor(peds.length * 0.1)),
    `Almost all calm walking pedestrians must stay on sidewalks/plaza, got ${postWalkOnRoad}/${peds.length} on asphalt`
  );
});

test('hijack: parked car triggers door-forcing animation before entering; occupied car pulls owner out', () => {
  const player = createInitialPlayer();
  const vehicles = createInitialVehicles();
  const peds = createInitialPedestrians();

  // 1. Parked unoccupied car -> force_door -> open_door -> enter_seat -> close_door
  const parked = vehicles.find((v) => v.occupiedBy === 'none' && v.kind !== 'moto');
  assert.ok(parked);
  player.lat = parked.lat;
  player.lng = parked.lng;

  const seqParked = startHijackSequence(player, parked);
  assert.ok(seqParked);
  assert.equal(seqParked.hadDriver, false);

  const phasesSeen = new Set<string>();
  let forceCount = 0;
  let forcedOpen = false;
  let closed = false;
  let completed = false;
  let maxDoorRattleDuringForce = 0;

  for (let i = 0; i < 120; i++) {
    const res = stepHijackSequence(seqParked, player, parked, peds, 0.025, {
      onDoorForce: () => {
        forceCount++;
      },
      onDoorOpen: (_v, forced) => {
        if (forced) forcedOpen = true;
      },
      onDoorClose: () => {
        closed = true;
      },
      onComplete: () => {
        completed = true;
      },
    });
    phasesSeen.add(seqParked.phase);
    if (seqParked.phase === 'force_door') {
      maxDoorRattleDuringForce = Math.max(maxDoorRattleDuringForce, parked.doorOpenAngle ?? 0);
    }
    if (res.done) break;
  }

  assert.equal(completed, true);
  assert.equal(phasesSeen.has('force_door'), true, 'Parked car must play force_door phase');
  assert.equal(phasesSeen.has('open_door'), true);
  assert.equal(phasesSeen.has('enter_seat'), true);
  assert.equal(phasesSeen.has('close_door'), true);
  assert.ok(forceCount >= 2, `Expected multiple door yank cues, got ${forceCount}`);
  assert.ok(maxDoorRattleDuringForce > 0.03, 'Locked door should rattle during force_door');
  assert.equal(forcedOpen, true);
  assert.equal(closed, true);
  assert.equal(player.vehicleId, parked.id);
  assert.equal(parked.occupiedBy, 'player');
  assert.equal(parked.doorOpenAngle, 0);

  // 2. Occupied NPC car -> pull_driver -> ejects fleeing owner -> raises wanted -> boards
  exitVehicle(player, vehicles);
  assert.ok((parked.doorOpenAngle ?? 0) > 0.5, 'Exiting vehicle swings door open');

  const npcCar = vehicles.find((v) => v.occupiedBy === 'npc' && v.kind !== 'moto');
  assert.ok(npcCar);
  player.lat = npcCar.lat;
  player.lng = npcCar.lng;
  player.wantedLevel = 0;
  const pedCountBefore = peds.length;

  const seqOcc = startHijackSequence(player, npcCar);
  assert.ok(seqOcc);
  assert.equal(seqOcc.hadDriver, true);

  const occPhases = new Set<string>();
  let sawEjectedVisual = false;
  let ejectedPedId: string | null = null;
  let completedOcc = false;

  for (let i = 0; i < 120; i++) {
    const res = stepHijackSequence(seqOcc, player, npcCar, peds, 0.025, {
      onOwnerEjected: (_v, ped) => {
        ejectedPedId = ped.id;
      },
      onComplete: () => {
        completedOcc = true;
      },
    });
    occPhases.add(seqOcc.phase);
    if (seqOcc.ejectedDriver?.active) sawEjectedVisual = true;
    if (res.done) break;
  }

  assert.equal(completedOcc, true);
  assert.equal(occPhases.has('pull_driver'), true, 'Occupied car must play pull_driver phase');
  assert.equal(occPhases.has('force_door'), false, 'Occupied car does not play locked force_door');
  assert.equal(sawEjectedVisual, true, 'Driver ejection visual must appear during pull_driver');
  assert.ok(ejectedPedId && peds.length === pedCountBefore + 1, 'Ejected owner must spawn as fleeing ped');
  const spawnedOwner = peds.find((p) => p.id === ejectedPedId);
  assert.ok(spawnedOwner && spawnedOwner.state === 'flee');
  assert.ok(player.wantedLevel >= 1, 'Carjacking occupied vehicle must trigger wanted level');
  assert.equal(player.vehicleId, npcCar.id);
});


