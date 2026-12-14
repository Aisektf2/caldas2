import {
  CALDAS_ROAD_NODES,
  findNearestRoadNodeXZ,
  getRoadNodeById,
  isOnAsphaltRoadXZ,
  latToZ,
  lngToX,
  metersXZToLatLng,
  projectToSidewalkXZ,
} from './geo';
import { pushPointOutOfWorld } from './physics';
import type { Pedestrian, PlayerState, Vehicle, VehicleKind } from './types';

export interface VehicleSpec {
  name: string;
  maxSpeed: number;
  accel: number;
  turnRate: number;
  lengthM: number;
  widthM: number;
  mass: number;
  hp: number;
  colors: string[];
  accentColor: string;
}

export const VEHICLE_SPECS: Record<VehicleKind, VehicleSpec> = {
  taxi: {
    name: 'Taxi Caldeño',
    maxSpeed: 34, // ~122 km/h
    accel: 16.5,
    turnRate: 2.55,
    lengthM: 4.35,
    widthM: 1.82,
    mass: 1350,
    hp: 115,
    colors: ['#f5b800', '#eab308'],
    accentColor: '#111827',
  },
  sedan: {
    name: 'Sedán Aburrá',
    maxSpeed: 36,
    accel: 17.2,
    turnRate: 2.6,
    lengthM: 4.45,
    widthM: 1.84,
    mass: 1400,
    hp: 110,
    colors: ['#dc2626', '#2563eb', '#e2e8f0', '#059669', '#334155'],
    accentColor: '#94a3b8',
  },
  suv: {
    name: 'Campero 4x4 Montaña',
    maxSpeed: 33,
    accel: 15.2,
    turnRate: 2.2,
    lengthM: 4.75,
    widthM: 2.02,
    mass: 1950,
    hp: 165,
    colors: ['#166534', '#7c2d12', '#1e293b', '#b45309'],
    accentColor: '#e2e8f0',
  },
  police: {
    name: 'Patrulla Policía Caldas',
    maxSpeed: 40, // ~144 km/h
    accel: 19.5,
    turnRate: 2.75,
    lengthM: 4.6,
    widthM: 1.88,
    mass: 1600,
    hp: 155,
    colors: ['#f8fafc'],
    accentColor: '#15803d',
  },
  chiva: {
    name: 'Chiva / Buseta Sur',
    maxSpeed: 26,
    accel: 11.0,
    turnRate: 1.75,
    lengthM: 7.1,
    widthM: 2.38,
    mass: 4200,
    hp: 250,
    colors: ['#0284c7', '#be123c', '#0f766e'],
    accentColor: '#f59e0b',
  },
  moto: {
    name: 'Moto Urbana 200',
    maxSpeed: 41, // ~148 km/h
    accel: 22.5,
    turnRate: 3.35,
    lengthM: 2.15,
    widthM: 0.85,
    mass: 240,
    hp: 75,
    colors: ['#ef4444', '#111827', '#0ea5e9', '#f97316'],
    accentColor: '#f4f1ea',
  },
};

export function createInitialPlayer(): PlayerState {
  // Spawn right along the open northern edge of real Parque Principal Santander facing Calle 129 Sur (-PI/2)
  const safe = pushPointOutOfWorld(2.5, -24.5, 1.0);
  const spawnLL = metersXZToLatLng(safe.x, safe.z);
  return {
    lat: spawnLL.lat,
    lng: spawnLL.lng,
    heading: -Math.PI / 2,
    speed: 0,
    hp: 100,
    maxHp: 100,
    stamina: 100,
    cash: 250,
    wantedLevel: 0,
    wantedTimer: 0,
    wantedEscaping: false,
    wantedEvadeProgress: 0,
    bustedProgress: 0,
    vehicleId: null,
    walkPhase: 0,
    hitFlash: 0,
    verticalY: 0,
    verticalVel: 0,
  };
}

function makeVehicleAtXZ(
  id: string,
  kind: VehicleKind,
  rawX: number,
  rawZ: number,
  heading: number,
  occupiedBy: 'none' | 'npc',
  targetNodeId: string,
  prevNodeId: string,
  colorIndex = 0
): Vehicle {
  const spec = VEHICLE_SPECS[kind];
  const safe = pushPointOutOfWorld(rawX, rawZ, spec.widthM * 0.55);
  const ll = metersXZToLatLng(safe.x, safe.z);
  return {
    id,
    kind,
    name: spec.name,
    lat: ll.lat,
    lng: ll.lng,
    heading,
    speed: occupiedBy === 'npc' ? spec.maxSpeed * 0.34 : 0,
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
    rpmNorm: 0.16,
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
    color: spec.colors[colorIndex % spec.colors.length],
    accentColor: spec.accentColor,
    occupiedBy,
    sirenOn: false,
    hitFlash: 0,
    doorOpenAngle: 0,
    aiTargetNodeId: targetNodeId,
    aiPrevNodeId: prevNodeId,
    aiWaitTimer: 0,
  };
}

export function createInitialVehicles(): Vehicle[] {
  const nNorth = findNearestRoadNodeXZ(8, -35, 1);
  const nWest = findNearestRoadNodeXZ(-31, 6, 1);
  const nEast = findNearestRoadNodeXZ(36, 10, 1);
  const nSouth = findNearestRoadNodeXZ(12, 36, 1);

  const list: Vehicle[] = [
    // Hero parked vehicles along real Calle 129 Sur & Parque Principal perimeter
    makeVehicleAtXZ('veh-hero-taxi', 'taxi', 7.5, -34.2, -0.06, 'none', nNorth.neighbors[0] ?? nNorth.id, nNorth.id, 0),
    makeVehicleAtXZ('veh-hero-moto', 'moto', -4.5, -33.2, Math.PI - 0.06, 'none', nNorth.neighbors[0] ?? nNorth.id, nNorth.id, 0),
    makeVehicleAtXZ('veh-hero-suv', 'suv', -31.5, 6.0, -Math.PI / 2, 'none', nWest.neighbors[0] ?? nWest.id, nWest.id, 0),
    makeVehicleAtXZ('veh-hero-chiva', 'chiva', 35.5, 10.0, Math.PI / 2, 'none', nEast.neighbors[0] ?? nEast.id, nEast.id, 0),
    makeVehicleAtXZ('veh-hero-sedan', 'sedan', 14.0, 36.2, Math.PI, 'none', nSouth.neighbors[0] ?? nSouth.id, nSouth.id, 1),
  ];

  // Spread 18 NPC vehicles evenly across real Caldas drivable streets
  const kinds: VehicleKind[] = ['taxi', 'sedan', 'suv', 'chiva', 'moto', 'police', 'sedan', 'taxi'];
  const targetCount = 18;
  const totalNodes = CALDAS_ROAD_NODES.length;
  const stride = Math.max(1, Math.floor(totalNodes / (targetCount + 4)));
  let idx = 0;

  for (let nIdx = 0; nIdx < totalNodes && idx < targetCount; nIdx += stride) {
    const node = CALDAS_ROAD_NODES[nIdx];
    const nx = lngToX(node.lng);
    const nz = latToZ(node.lat);
    // Keep immediate spawn plaza clear so NPC cars don't spawn on top of hero cars
    if (Math.hypot(nx - 2, nz + 30) < 42) continue;

    const neighborId = node.neighbors[0];
    const nb = neighborId ? getRoadNodeById(neighborId) : undefined;
    if (!nb) continue;

    const heading = Math.atan2(latToZ(nb.lat) - nz, lngToX(nb.lng) - nx);
    const kind = kinds[idx % kinds.length];
    list.push(makeVehicleAtXZ(`veh-ai-${idx}`, kind, nx, nz, heading, 'npc', nb.id, node.id, idx));
    idx++;
  }

  return list;
}

const SHIRT_COLORS = ['#0284c7', '#e11d48', '#d97706', '#059669', '#7c3aed', '#475569', '#f59e0b'];
const HAIR_COLORS = ['#111827', '#3f2e21', '#27272a', '#78350f'];

const CITIZEN_QUOTES = [
  '¡Qué chimba de clima hoy en Caldas!',
  '¿Va pa’ La Inmaculada o pa’l Estadio?',
  'Cuidado bajando por la Carrera 50.',
  'Un tintico en el Parque Principal cae perfecto.',
  'Ojo pues que la patrulla está rondando.',
  'Por la Calle 129 Sur hay buen comercio.',
];

const VENDOR_QUOTES = [
  '¡Empanaditas calientes y tinto!',
  '¡Arepas de chócolo recién hechas!',
  '¡Frutica fresca del sur del valle!',
];

const POLICE_QUOTES = [
  'Circular con precaución por el centro.',
  'Patrullaje preventivo en Parque Santander.',
];

export function createInitialPedestrians(): Pedestrian[] {
  const list: Pedestrian[] = [];
  const total = 28;
  const stride = Math.max(1, Math.floor(CALDAS_ROAD_NODES.length / total));

  for (let i = 0; i < total; i++) {
    let x = 0;
    let z = 0;
    let heading = 0;
    let targetNodeId = 'plaza';
    let prevNodeId = 'plaza';
    let sidewalkSide: 1 | -1 = i % 2 === 0 ? 1 : -1;

    if (i < 6) {
      // Stroll inside cobblestone Parque Principal Santander plaza (strictly off perimeter streets)
      const ang = (i / 6) * Math.PI * 2;
      const rad = 11.5 + (i % 2) * 4.5;
      x = Math.cos(ang) * rad;
      z = Math.sin(ang) * rad;
      heading = ang + Math.PI / 2;
      prevNodeId = 'plaza';
      targetNodeId = 'plaza';
    } else {
      let found = false;
      for (let attempt = 0; attempt < 8 && !found; attempt++) {
        const node = CALDAS_ROAD_NODES[((i + attempt * 5) * stride) % CALDAS_ROAD_NODES.length];
        const nextId = node.neighbors[(i + attempt) % node.neighbors.length] ?? node.id;
        const nb = getRoadNodeById(nextId) ?? node;
        const midX = (lngToX(node.lng) + lngToX(nb.lng)) * 0.5;
        const midZ = (latToZ(node.lat) + latToZ(nb.lat)) * 0.5;
        const sw = projectToSidewalkXZ(midX, midZ, sidewalkSide);
        if (!sw.onSidewalk) continue;
        const safeSw = pushPointOutOfWorld(sw.x, sw.z, 0.42);
        if (isOnAsphaltRoadXZ(safeSw.x, safeSw.z, 0.1)) continue;
        x = safeSw.x;
        z = safeSw.z;
        heading = sw.heading;
        sidewalkSide = sw.side;
        prevNodeId = node.id;
        targetNodeId = nb.id;
        found = true;
      }
      if (!found) {
        const ang = (i / total) * Math.PI * 2;
        x = Math.cos(ang) * 14;
        z = Math.sin(ang) * 14;
        heading = ang + Math.PI / 2;
        prevNodeId = 'plaza';
        targetNodeId = 'plaza';
      }
    }

    const safe = pushPointOutOfWorld(x!, z!, 0.42);
    const ll = metersXZToLatLng(safe.x, safe.z);
    const role: Pedestrian['role'] =
      i % 9 === 0 ? 'police' : i % 4 === 0 ? 'vendor' : 'citizen';
    const quotes =
      role === 'police' ? POLICE_QUOTES : role === 'vendor' ? VENDOR_QUOTES : CITIZEN_QUOTES;

    list.push({
      id: `ped-${i}`,
      lat: ll.lat,
      lng: ll.lng,
      heading,
      speed: role === 'vendor' ? 0.55 : 1.45 + (i % 3) * 0.25,
      shirtColor: role === 'police' ? '#15803d' : SHIRT_COLORS[i % SHIRT_COLORS.length],
      hairColor: HAIR_COLORS[i % HAIR_COLORS.length],
      role,
      state: 'walk',
      koTimer: 0,
      walkPhase: i * 0.7,
      hitFlash: 0,
      targetNodeId,
      prevNodeId,
      sidewalkSide,
      dialogueText: i % 2 === 0 ? quotes[i % quotes.length] : null,
      dialogueTimer: 4 + (i % 6) * 1.5,
    });
  }

  return list;
}
