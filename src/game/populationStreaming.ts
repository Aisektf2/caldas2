import {
  CALDAS_ROAD_NODES,
  getRoadNodeById,
  isOnAsphaltRoadXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
  projectToSidewalkXZ,
} from './geo';
import { pushPointOutOfWorld } from './physics';
import type { Pedestrian, PlayerState, Vehicle, VehicleKind } from './types';
import { VEHICLE_SPECS } from './worldInit';

export interface PopulationStreamConfig {
  targetNpcVehicles: number;
  targetPeds: number;
  vehicleDespawnDistM: number;
  vehicleSpawnMinM: number;
  vehicleSpawnMaxM: number;
  pedDespawnDistM: number;
  pedSpawnMinM: number;
  pedSpawnMaxM: number;
}

export interface PopulationStreamResult {
  recycledVehicles: number;
  recycledPeds: number;
}

const STREAM_VEHICLE_KINDS: VehicleKind[] = [
  'taxi',
  'sedan',
  'suv',
  'chiva',
  'moto',
  'sedan',
  'taxi',
  'police',
];

const STREAM_SHIRT_COLORS = [
  '#0284c7',
  '#e11d48',
  '#d97706',
  '#059669',
  '#7c3aed',
  '#475569',
  '#f59e0b',
];
const STREAM_HAIR_COLORS = ['#111827', '#3f2e21', '#27272a', '#78350f'];
const STREAM_CITIZEN_QUOTES = [
  '¡Qué chimba de clima hoy en Caldas!',
  '¿Va pa’ La Inmaculada o pa’l Estadio?',
  'Cuidado bajando por la Carrera 50.',
  'Un tintico en el Parque Principal cae perfecto.',
  'Ojo pues que la patrulla está rondando.',
  'Por la Calle 129 Sur hay buen comercio.',
];
const STREAM_VENDOR_QUOTES = [
  '¡Empanaditas calientes y tinto!',
  '¡Arepas de chócolo recién hechas!',
  '¡Frutica fresca del sur del valle!',
];
const STREAM_POLICE_QUOTES = [
  'Circular con precaución por el centro.',
  'Patrullaje preventivo en Parque Santander.',
];

// Precomputed node XZ coordinates for zero-allocation bubble scans
const NODE_XZ = CALDAS_ROAD_NODES.map((n) => ({
  node: n,
  x: lngToX(n.lng),
  z: latToZ(n.lat),
}));

/**
 * Picks a drivable road node inside the spawn annulus [minR, maxR] around (px, pz),
 * biased toward streets ahead of the player's heading when moving and avoiding existing actors.
 */
function pickBubbleRoadNode(
  px: number,
  pz: number,
  heading: number,
  speed: number,
  minR: number,
  maxR: number,
  avoidXZ: Array<{ x: number; z: number }>,
  minClearanceM: number,
  rng: () => number
) {
  const minR2 = minR * minR;
  const maxR2 = maxR * maxR;
  const clear2 = minClearanceM * minClearanceM;
  const fwdX = Math.cos(heading);
  const fwdZ = Math.sin(heading);
  const preferAhead = speed > 4.0;

  let bestEntry: (typeof NODE_XZ)[number] | null = null;
  let bestScore = -Infinity;

  // Deterministic/fast strided scan across road nodes (no array allocations)
  const total = NODE_XZ.length;
  const start = Math.floor(rng() * total);
  const step = total > 180 ? 2 : 1;

  for (let k = 0; k < total; k += step) {
    const entry = NODE_XZ[(start + k) % total];
    if (entry.node.neighbors.length === 0) continue;
    const dx = entry.x - px;
    const dz = entry.z - pz;
    const d2 = dx * dx + dz * dz;
    if (d2 < minR2 || d2 > maxR2) continue;

    let blocked = false;
    for (let a = 0; a < avoidXZ.length; a++) {
      const adx = entry.x - avoidXZ[a].x;
      const adz = entry.z - avoidXZ[a].z;
      if (adx * adx + adz * adz < clear2) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    const invD = 1 / Math.sqrt(d2);
    const forwardDot = (dx * fwdX + dz * fwdZ) * invD;
    const jitter = rng() * 0.45;
    const mainBonus = entry.node.isMain ? 0.25 : 0;
    const score = (preferAhead ? forwardDot * 1.15 : 0) + mainBonus + jitter;
    if (score > bestScore) {
      bestScore = score;
      bestEntry = entry;
      if (bestScore > 1.35) break;
    }
  }

  return bestEntry;
}

/**
 * Dynamically maintains an active population bubble of NPC vehicles and pedestrians
 * centered around the player's current location in Caldas.
 * - Far NPCs/vehicles outside the despawn radius are recycled into streets near/ahead of the player.
 * - Population counts scale live with user Graphics Density settings without restarting the world.
 * - Never recycles the player's vehicle, hero parked vehicles, or active pursuing police patrols.
 */
export function syncWorldPopulationBubble(
  player: PlayerState,
  vehicles: Vehicle[],
  peds: Pedestrian[],
  config: PopulationStreamConfig,
  nextIdCounter: { vehicle: number; ped: number },
  rng: () => number = Math.random
): PopulationStreamResult {
  const px = lngToX(player.lng);
  const pz = latToZ(player.lat);
  const vehDespawn2 = config.vehicleDespawnDistM * config.vehicleDespawnDistM;
  const pedDespawn2 = config.pedDespawnDistM * config.pedDespawnDistM;

  let recycledVehicles = 0;
  let recycledPeds = 0;

  // Track occupied positions so newly streamed vehicles never overlap existing cars
  const avoidVehXZ: Array<{ x: number; z: number }> = [{ x: px, z: pz }];
  const ambientIndices: Array<{ idx: number; dist2: number; wreckedOrFar: boolean }> = [];

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const vx = lngToX(v.lng);
    const vz = latToZ(v.lat);
    avoidVehXZ.push({ x: vx, z: vz });

    if (v.occupiedBy === 'player' || v.id.startsWith('veh-hero-')) continue;
    // Keep pursuing police units active while player is wanted within chase range
    if (v.kind === 'police' && player.wantedLevel > 0 && v.hp > 0) continue;

    const dx = vx - px;
    const dz = vz - pz;
    const dist2 = dx * dx + dz * dz;
    const isWreckedFar = v.hp <= 0 && dist2 > 65 * 65;
    const isTooFar = dist2 > vehDespawn2;
    if (v.occupiedBy === 'npc' || isWreckedFar || isTooFar) {
      ambientIndices.push({ idx: i, dist2, wreckedOrFar: isWreckedFar || isTooFar });
    }
  }

  // Prune excess ambient NPC vehicles if density setting was lowered
  if (ambientIndices.length > config.targetNpcVehicles) {
    ambientIndices.sort((a, b) => b.dist2 - a.dist2);
    const toRemove = ambientIndices.length - config.targetNpcVehicles;
    const removeSet = new Set<number>();
    for (let r = 0; r < toRemove; r++) {
      if (ambientIndices[r].dist2 > 85 * 85 || vehicles[ambientIndices[r].idx].hp <= 0) {
        removeSet.add(ambientIndices[r].idx);
      }
    }
    if (removeSet.size > 0) {
      let write = 0;
      for (let i = 0; i < vehicles.length; i++) {
        if (!removeSet.has(i)) {
          vehicles[write++] = vehicles[i];
        }
      }
      vehicles.length = write;
    }
  }

  // Recycle out-of-bubble or far wrecked ambient vehicles into streets around the player
  let currentAmbientCount = 0;
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.occupiedBy === 'player' || v.id.startsWith('veh-hero-')) continue;
    if (v.kind === 'police' && player.wantedLevel > 0 && v.hp > 0) continue;
    currentAmbientCount++;

    const vx = lngToX(v.lng);
    const vz = latToZ(v.lat);
    const dx = vx - px;
    const dz = vz - pz;
    const dist2 = dx * dx + dz * dz;
    const needsRecycle = dist2 > vehDespawn2 || (v.hp <= 0 && dist2 > 65 * 65);
    if (!needsRecycle) continue;

    const spawnEntry = pickBubbleRoadNode(
      px,
      pz,
      player.heading,
      player.speed,
      config.vehicleSpawnMinM,
      config.vehicleSpawnMaxM,
      avoidVehXZ,
      14,
      rng
    );
    if (!spawnEntry) continue;

    const nbId = spawnEntry.node.neighbors[Math.floor(rng() * spawnEntry.node.neighbors.length)] ?? spawnEntry.node.id;
    const nb = getRoadNodeById(nbId);
    const heading = nb
      ? Math.atan2(latToZ(nb.lat) - spawnEntry.z, lngToX(nb.lng) - spawnEntry.x)
      : rng() * Math.PI * 2;
    const safe = pushPointOutOfWorld(spawnEntry.x, spawnEntry.z, v.widthM * 0.55);
    const ll = metersXZToLatLng(safe.x, safe.z);

    v.lat = ll.lat;
    v.lng = ll.lng;
    v.heading = heading;
    v.speed = v.maxSpeed * 0.34;
    v.lateralSpeed = 0;
    v.steerAngle = 0;
    v.pitchImpulse = 0;
    v.rollAngle = 0;
    v.suspOffset = 0;
    v.suspVel = 0;
    v.hp = v.maxHp;
    v.frontDamage = 0;
    v.rearDamage = 0;
    v.sideDamage = 0;
    v.occupiedBy = 'npc';
    v.sirenOn = false;
    v.hitFlash = 0;
    v.aiTargetNodeId = nb ? nb.id : spawnEntry.node.id;
    v.aiPrevNodeId = spawnEntry.node.id;
    v.aiWaitTimer = 0;
    avoidVehXZ.push({ x: safe.x, z: safe.z });
    recycledVehicles++;
  }

  // Spawn additional NPC vehicles when target density exceeds current ambient pool
  while (currentAmbientCount < config.targetNpcVehicles) {
    const spawnEntry = pickBubbleRoadNode(
      px,
      pz,
      player.heading,
      player.speed,
      config.vehicleSpawnMinM,
      config.vehicleSpawnMaxM,
      avoidVehXZ,
      14,
      rng
    );
    if (!spawnEntry) break;

    const idx = nextIdCounter.vehicle++;
    const kind = STREAM_VEHICLE_KINDS[idx % STREAM_VEHICLE_KINDS.length];
    const spec = VEHICLE_SPECS[kind];
    const nbId = spawnEntry.node.neighbors[Math.floor(rng() * spawnEntry.node.neighbors.length)] ?? spawnEntry.node.id;
    const nb = getRoadNodeById(nbId);
    const heading = nb
      ? Math.atan2(latToZ(nb.lat) - spawnEntry.z, lngToX(nb.lng) - spawnEntry.x)
      : rng() * Math.PI * 2;
    const safe = pushPointOutOfWorld(spawnEntry.x, spawnEntry.z, spec.widthM * 0.55);
    const ll = metersXZToLatLng(safe.x, safe.z);

    vehicles.push({
      id: `veh-ai-stream-${idx}`,
      kind,
      name: spec.name,
      lat: ll.lat,
      lng: ll.lng,
      heading,
      speed: spec.maxSpeed * 0.34,
      lateralSpeed: 0,
      steerAngle: 0,
      pitchImpulse: 0,
      rollAngle: 0,
      suspOffset: 0,
      suspVel: 0,
      braking: false,
      reversing: false,
      handbraking: false,
      gear: 1,
      rpmNorm: 0.18,
      maxSpeed: spec.maxSpeed,
      accel: spec.accel,
      turnRate: spec.turnRate,
      lengthM: spec.lengthM,
      widthM: spec.widthM,
      mass: spec.mass,
      hp: spec.hp,
      maxHp: spec.hp,
      frontDamage: 0,
      rearDamage: 0,
      sideDamage: 0,
      smokeTimer: 0,
      color: spec.colors[idx % spec.colors.length],
      accentColor: spec.accentColor,
      occupiedBy: 'npc',
      sirenOn: false,
      hitFlash: 0,
      aiTargetNodeId: nb ? nb.id : spawnEntry.node.id,
      aiPrevNodeId: spawnEntry.node.id,
      aiWaitTimer: 0,
    });
    avoidVehXZ.push({ x: safe.x, z: safe.z });
    currentAmbientCount++;
    recycledVehicles++;
  }

  // --- PEDESTRIAN BUBBLE STREAMING ---
  if (peds.length > config.targetPeds) {
    // Drop farthest pedestrians first when user lowers crowd density
    const scored = peds.map((ped, idx) => {
      const dx = lngToX(ped.lng) - px;
      const dz = latToZ(ped.lat) - pz;
      return { idx, dist2: dx * dx + dz * dz };
    });
    scored.sort((a, b) => b.dist2 - a.dist2);
    const removeCount = peds.length - config.targetPeds;
    const dropSet = new Set<number>();
    for (let r = 0; r < removeCount; r++) {
      dropSet.add(scored[r].idx);
    }
    let write = 0;
    for (let i = 0; i < peds.length; i++) {
      if (!dropSet.has(i)) peds[write++] = peds[i];
    }
    peds.length = write;
  }

  const avoidPedXZ: Array<{ x: number; z: number }> = [{ x: px, z: pz }];
  for (let i = 0; i < peds.length; i++) {
    const ped = peds[i];
    const pdx = lngToX(ped.lng);
    const pdz = latToZ(ped.lat);
    const dx = pdx - px;
    const dz = pdz - pz;
    const dist2 = dx * dx + dz * dz;
    const needsRecycle = dist2 > pedDespawn2 || (ped.state === 'ko' && dist2 > 55 * 55);

    if (!needsRecycle) {
      avoidPedXZ.push({ x: pdx, z: pdz });
      continue;
    }

    let chosenSafe: { x: number; z: number } | null = null;
    let chosenSw: ReturnType<typeof projectToSidewalkXZ> | null = null;
    let chosenPrevId = '';
    let chosenTargetId = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const spawnEntry = pickBubbleRoadNode(
        px,
        pz,
        player.heading,
        player.speed,
        config.pedSpawnMinM,
        config.pedSpawnMaxM,
        avoidPedXZ,
        6,
        rng
      );
      if (!spawnEntry) break;
      const targetId =
        spawnEntry.node.neighbors[Math.floor(rng() * spawnEntry.node.neighbors.length)] ??
        spawnEntry.node.id;
      const nb = getRoadNodeById(targetId) ?? spawnEntry.node;
      const midX = (spawnEntry.x + lngToX(nb.lng)) * 0.5;
      const midZ = (spawnEntry.z + latToZ(nb.lat)) * 0.5;
      const sw = projectToSidewalkXZ(midX, midZ, rng() < 0.5 ? 1 : -1);
      if (!sw.onSidewalk) continue;
      const safe = pushPointOutOfWorld(sw.x, sw.z, 0.42);
      if (isOnAsphaltRoadXZ(safe.x, safe.z, 0.1)) continue;
      chosenSafe = safe;
      chosenSw = sw;
      chosenPrevId = spawnEntry.node.id;
      chosenTargetId = nb.id;
      break;
    }
    if (!chosenSafe || !chosenSw) continue;

    const ll = metersXZToLatLng(chosenSafe.x, chosenSafe.z);

    ped.lat = ll.lat;
    ped.lng = ll.lng;
    ped.heading = chosenSw.heading;
    ped.state = 'walk';
    ped.koTimer = 0;
    ped.hitFlash = 0;
    ped.prevNodeId = chosenPrevId;
    ped.targetNodeId = chosenTargetId;
    ped.sidewalkSide = chosenSw.side;
    avoidPedXZ.push({ x: chosenSafe.x, z: chosenSafe.z });
    recycledPeds++;
  }

  let spawnFailures = 0;
  while (peds.length < config.targetPeds && spawnFailures < 8) {
    const spawnEntry = pickBubbleRoadNode(
      px,
      pz,
      player.heading,
      player.speed,
      config.pedSpawnMinM,
      config.pedSpawnMaxM,
      avoidPedXZ,
      6,
      rng
    );
    if (!spawnEntry) break;

    const idx = nextIdCounter.ped++;
    const targetId =
      spawnEntry.node.neighbors[Math.floor(rng() * spawnEntry.node.neighbors.length)] ??
      spawnEntry.node.id;
    const nb = getRoadNodeById(targetId) ?? spawnEntry.node;
    const midX = (spawnEntry.x + lngToX(nb.lng)) * 0.5;
    const midZ = (spawnEntry.z + latToZ(nb.lat)) * 0.5;
    const sw = projectToSidewalkXZ(midX, midZ, idx % 2 === 0 ? 1 : -1);
    const safe = pushPointOutOfWorld(sw.x, sw.z, 0.42);
    if (!sw.onSidewalk || isOnAsphaltRoadXZ(safe.x, safe.z, 0.1)) {
      spawnFailures++;
      continue;
    }
    const ll = metersXZToLatLng(safe.x, safe.z);
    const role: Pedestrian['role'] =
      idx % 9 === 0 ? 'police' : idx % 4 === 0 ? 'vendor' : 'citizen';
    const quotes =
      role === 'police'
        ? STREAM_POLICE_QUOTES
        : role === 'vendor'
        ? STREAM_VENDOR_QUOTES
        : STREAM_CITIZEN_QUOTES;

    peds.push({
      id: `ped-stream-${idx}`,
      lat: ll.lat,
      lng: ll.lng,
      heading: sw.heading,
      speed: role === 'vendor' ? 0.55 : 1.45 + (idx % 3) * 0.25,
      shirtColor: role === 'police' ? '#15803d' : STREAM_SHIRT_COLORS[idx % STREAM_SHIRT_COLORS.length],
      hairColor: STREAM_HAIR_COLORS[idx % STREAM_HAIR_COLORS.length],
      role,
      state: 'walk',
      koTimer: 0,
      walkPhase: rng() * Math.PI * 2,
      hitFlash: 0,
      targetNodeId: nb.id,
      prevNodeId: spawnEntry.node.id,
      sidewalkSide: sw.side,
      dialogueText: idx % 2 === 0 ? quotes[idx % quotes.length] : null,
      dialogueTimer: 4 + (idx % 6) * 1.5,
    });
    avoidPedXZ.push({ x: safe.x, z: safe.z });
    recycledPeds++;
  }

  return { recycledVehicles, recycledPeds };
}
