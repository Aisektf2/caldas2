import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compass,
  Crosshair,
  Flag,
  Layers,
  MapPin,
  Minus,
  Navigation,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  CALDAS_OFFLINE_PLACES,
  getRoadNameAtXZ,
  getSectorName,
  haversineMeters,
  latToZ,
  lngToX,
  metersXZToLatLng,
} from '../game/geo';
import {
  ATLAS_MIN_X,
  ATLAS_MIN_Z,
  ATLAS_PX_PER_M,
  ATLAS_SIZE,
  getOfflineCaldasAtlas,
  worldXZToAtlasPx,
  type OfflineMapTheme,
} from '../game/offlineMapRenderer';
import type { CaldasPlace, CustomWaypoint, LatLng, SideMission, Vehicle } from '../game/types';

interface GtaMenuMapProps {
  open: boolean;
  playerPos: LatLng;
  playerHeading: number;
  vehicles: Vehicle[];
  places: CaldasPlace[];
  missions: SideMission[];
  activeWaypoint: CustomWaypoint | null;
  onClose: () => void;
  onSelectDestination: (dest: LatLng, label: string) => void;
  onClearDestination: () => void;
  onLaunchMission?: (missionId: string) => void;
}

type MenuTab = 'map' | 'missions';

interface SelectedTarget {
  kind: 'place' | 'mission' | 'custom';
  title: string;
  subtitle: string;
  lat: number;
  lng: number;
  missionId?: string;
  rewardCash?: number;
}

export const GtaMenuMap: React.FC<GtaMenuMapProps> = ({
  open,
  playerPos,
  playerHeading,
  vehicles,
  places,
  missions,
  activeWaypoint,
  onClose,
  onSelectDestination,
  onClearDestination,
  onLaunchMission,
}) => {
  const [tab, setTab] = useState<MenuTab>('map');
  const [theme, setTheme] = useState<OfflineMapTheme>('tactical');
  const [showPlaces, setShowPlaces] = useState(true);
  const [showMissions, setShowMissions] = useState(true);
  const [showVehicles, setShowVehicles] = useState(true);
  const [searchText, setSearchText] = useState('');
  const [selected, setSelected] = useState<SelectedTarget | null>(null);

  // Camera state in world meters (x, z) + zoom (pixels per meter)
  const viewRef = useRef({
    cx: lngToX(playerPos.lng),
    cz: latToZ(playerPos.lat),
    pxPerM: 1.05,
  });
  const dragRef = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; origCx: number; origCz: number }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    origCx: 0,
    origCz: 0,
  });
  const [renderTick, setRenderTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const mergedPlaces = useMemo(() => {
    return places.length > 0 ? places : CALDAS_OFFLINE_PLACES;
  }, [places]);

  const filteredPlaces = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return mergedPlaces;
    return mergedPlaces.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.address.toLowerCase().includes(q)
    );
  }, [mergedPlaces, searchText]);

  // Center on player whenever the map opens
  useEffect(() => {
    if (!open) return;
    viewRef.current = {
      cx: lngToX(playerPos.lng),
      cz: latToZ(playerPos.lat),
      pxPerM: 1.05,
    };
    setRenderTick((t) => t + 1);
  }, [open, playerPos.lat, playerPos.lng]);

  // Close on Escape / G
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const screenToWorldXZ = useCallback((sx: number, sy: number, canvas: HTMLCanvasElement) => {
    const { cx, cz, pxPerM } = viewRef.current;
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    return {
      x: cx + (sx - cw * 0.5) / pxPerM,
      z: cz + (sy - ch * 0.5) / pxPerM,
    };
  }, []);

  const focusOnLatLng = useCallback((lat: number, lng: number, zoomPxPerM = 1.6) => {
    viewRef.current.cx = lngToX(lng);
    viewRef.current.cz = latToZ(lat);
    viewRef.current.pxPerM = Math.max(viewRef.current.pxPerM, zoomPxPerM);
    setRenderTick((t) => t + 1);
  }, []);

  const adjustZoom = useCallback((factor: number) => {
    viewRef.current.pxPerM = Math.max(0.45, Math.min(3.8, viewRef.current.pxPerM * factor));
    setRenderTick((t) => t + 1);
  }, []);

  // Draw the full 1:1 Offline GTA Menu Map
  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth;
      const cssH = canvas.clientHeight;
      if (cssW < 20 || cssH < 20) return;

      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const atlas = getOfflineCaldasAtlas(theme);
      const { cx, cz, pxPerM } = viewRef.current;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = theme === 'tactical' ? '#0c1118' : '#213022';
      ctx.fillRect(0, 0, cssW, cssH);

      // Draw 1:1 Offline Caldas Atlas
      const atlasC = worldXZToAtlasPx(cx, cz);
      const scale = pxPerM / ATLAS_PX_PER_M;

      ctx.save();
      ctx.translate(cssW * 0.5, cssH * 0.5);
      ctx.scale(scale, scale);
      ctx.drawImage(atlas, -atlasC.px, -atlasC.py);
      ctx.restore();

      const worldToScreen = (wx: number, wz: number) => ({
        x: cssW * 0.5 + (wx - cx) * pxPerM,
        y: cssH * 0.5 + (wz - cz) * pxPerM,
      });

      const llToScreen = (lat: number, lng: number) => worldToScreen(lngToX(lng), latToZ(lat));

      // Active Mission Route & Custom GPS Route
      const activeMission = missions.find((m) => m.status === 'active') ?? null;
      const drawRoute = (path: LatLng[], stroke: string, halo: string) => {
        if (path.length < 2) return;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        for (let i = 0; i < path.length; i++) {
          const p = llToScreen(path[i].lat, path[i].lng);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.strokeStyle = halo;
        ctx.lineWidth = 8;
        ctx.stroke();
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.restore();
      };

      if (activeMission && activeMission.routePath.length >= 2) {
        drawRoute(activeMission.routePath, '#34d399', 'rgba(6, 78, 59, 0.85)');
      }
      if (activeWaypoint && activeWaypoint.routePath.length >= 2) {
        drawRoute(activeWaypoint.routePath, '#a855f7', 'rgba(59, 7, 100, 0.85)');
      }

      // Live Vehicles
      if (showVehicles) {
        for (let i = 0; i < vehicles.length; i++) {
          const v = vehicles[i];
          if (v.occupiedBy === 'player' || v.hp <= 0) continue;
          const pt = llToScreen(v.lat, v.lng);
          if (pt.x < -12 || pt.x > cssW + 12 || pt.y < -12 || pt.y > cssH + 12) continue;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, v.kind === 'police' ? 4.2 : 2.8, 0, Math.PI * 2);
          ctx.fillStyle = v.kind === 'police' ? '#3b82f6' : v.kind === 'taxi' ? '#facc15' : '#94a3b8';
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = '#090d14';
          ctx.stroke();
        }
      }

      // Real Caldas POIs with collision-free label layout
      if (showPlaces) {
        const showLabels = pxPerM >= 1.15;
        ctx.font = '700 10px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const placedLabels: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
        const labelQueue: Array<{ x: number; y: number; text: string; isSel: boolean }> = [];

        for (let i = 0; i < mergedPlaces.length; i++) {
          const p = mergedPlaces[i];
          const pt = llToScreen(p.lat, p.lng);
          if (pt.x < -20 || pt.x > cssW + 20 || pt.y < -20 || pt.y > cssH + 20) continue;
          const isSel = selected?.kind === 'place' && selected.title === p.name;

          ctx.beginPath();
          ctx.arc(pt.x, pt.y, isSel ? 7 : 4.4, 0, Math.PI * 2);
          ctx.fillStyle = isSel ? '#38bdf8' : '#0f172a';
          ctx.fill();
          ctx.lineWidth = isSel ? 2.2 : 1.6;
          ctx.strokeStyle = isSel ? '#ffffff' : '#38bdf8';
          ctx.stroke();

          if (showLabels || isSel || i < 10) {
            const label = p.name.length > 24 ? `${p.name.slice(0, 23)}…` : p.name;
            if (isSel) {
              labelQueue.unshift({ x: pt.x + 8, y: pt.y, text: label, isSel: true });
            } else {
              labelQueue.push({ x: pt.x + 8, y: pt.y, text: label, isSel: false });
            }
          }
        }

        for (let i = 0; i < labelQueue.length; i++) {
          const item = labelQueue[i];
          const w = ctx.measureText(item.text).width + 6;
          const h = 14;
          const box = { x0: item.x - 2, y0: item.y - h * 0.5, x1: item.x + w, y1: item.y + h * 0.5 };
          let overlaps = false;
          if (!item.isSel) {
            for (let k = 0; k < placedLabels.length; k++) {
              const o = placedLabels[k];
              if (box.x0 < o.x1 && box.x1 > o.x0 && box.y0 < o.y1 && box.y1 > o.y0) {
                overlaps = true;
                break;
              }
            }
          }
          if (overlaps) continue;
          placedLabels.push(box);
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(9, 13, 20, 0.92)';
          ctx.strokeText(item.text, item.x, item.y);
          ctx.fillStyle = item.isSel ? '#7dd3fc' : '#e2e8f0';
          ctx.fillText(item.text, item.x, item.y);
        }
      }

      // Mission Blips
      if (showMissions) {
        for (let i = 0; i < missions.length; i++) {
          const m = missions[i];
          if (m.status === 'completed') continue;
          const isAct = m.status === 'active';
          const lat = isAct && m.stage === 'to_target' ? m.targetLat : m.pickupLat;
          const lng = isAct && m.stage === 'to_target' ? m.targetLng : m.pickupLng;
          const pt = llToScreen(lat, lng);

          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 10, 0, Math.PI * 2);
          ctx.fillStyle = isAct ? '#10b981' : '#f59e0b';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#090d14';
          ctx.stroke();

          ctx.fillStyle = '#090d14';
          ctx.font = '900 10.5px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(isAct ? '★' : 'M', pt.x, pt.y + 0.5);
        }
      }

      // Active Custom GPS Pin
      if (activeWaypoint) {
        const pt = llToScreen(activeWaypoint.lat, activeWaypoint.lng);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = '#a855f7';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }

      // Selected Preview Ring
      if (selected) {
        const pt = llToScreen(selected.lat, selected.lng);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 14, 0, Math.PI * 2);
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2.2;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Player Arrow
      const pPt = llToScreen(playerPos.lat, playerPos.lng);
      ctx.save();
      ctx.translate(pPt.x, pPt.y);
      ctx.rotate(playerHeading);
      ctx.beginPath();
      ctx.moveTo(11, 0);
      ctx.lineTo(-7, -7);
      ctx.lineTo(-3.5, 0);
      ctx.lineTo(-7, 7);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = '#090d14';
      ctx.stroke();
      ctx.restore();

      // Scale bar bottom-left of canvas
      const barMeters = pxPerM > 1.8 ? 50 : pxPerM > 0.9 ? 100 : 200;
      const barPx = barMeters * pxPerM;
      ctx.fillStyle = 'rgba(9, 13, 20, 0.8)';
      ctx.fillRect(14, cssH - 38, barPx + 24, 24);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(22, cssH - 22);
      ctx.lineTo(22 + barPx, cssH - 22);
      ctx.stroke();
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '700 10px monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`${barMeters} m · ESCALA 1:1`, 22, cssH - 28);

      ctx.restore();
    };

    draw();
    window.addEventListener('resize', draw);
    return () => window.removeEventListener('resize', draw);
  }, [
    open,
    theme,
    renderTick,
    playerPos,
    playerHeading,
    vehicles,
    mergedPlaces,
    missions,
    activeWaypoint,
    showPlaces,
    showMissions,
    showVehicles,
    selected,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origCx: viewRef.current.cx,
      origCz: viewRef.current.cz,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.hypot(dx, dy) > 4) dragRef.current.moved = true;
    const maxBound = ATLAS_SIZE / ATLAS_PX_PER_M;
    const nextCx = dragRef.current.origCx - dx / viewRef.current.pxPerM;
    const nextCz = dragRef.current.origCz - dy / viewRef.current.pxPerM;
    viewRef.current.cx = Math.max(ATLAS_MIN_X, Math.min(ATLAS_MIN_X + maxBound, nextCx));
    viewRef.current.cz = Math.max(ATLAS_MIN_Z, Math.min(ATLAS_MIN_Z + maxBound, nextCz));
    setRenderTick((t) => t + 1);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const wasDrag = dragRef.current.moved;
    dragRef.current.active = false;
    if (wasDrag) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorldXZ(sx, sy, canvas);
    const clickLL = metersXZToLatLng(world.x, world.z);

    // 1. Check click on any mission blip
    if (showMissions) {
      for (const m of missions) {
        if (m.status === 'completed') continue;
        const lat = m.status === 'active' && m.stage === 'to_target' ? m.targetLat : m.pickupLat;
        const lng = m.status === 'active' && m.stage === 'to_target' ? m.targetLng : m.pickupLng;
        const distPx = Math.hypot(lngToX(lng) - world.x, latToZ(lat) - world.z) * viewRef.current.pxPerM;
        if (distPx <= 16) {
          setSelected({
            kind: 'mission',
            title: m.title,
            subtitle: `${m.pickupName} → ${m.targetName}`,
            lat,
            lng,
            missionId: m.id,
            rewardCash: m.rewardCash,
          });
          return;
        }
      }
    }

    // 2. Check click on any POI blip
    if (showPlaces) {
      for (const p of mergedPlaces) {
        const distPx = Math.hypot(lngToX(p.lng) - world.x, latToZ(p.lat) - world.z) * viewRef.current.pxPerM;
        if (distPx <= 13) {
          setSelected({
            kind: 'place',
            title: p.name,
            subtitle: `${p.category} · ${p.address}`,
            lat: p.lat,
            lng: p.lng,
          });
          onSelectDestination({ lat: p.lat, lng: p.lng }, p.name);
          return;
        }
      }
    }

    // 3. Otherwise drop a custom GPS waypoint directly on that exact 1:1 street/point!
    const road = getRoadNameAtXZ(world.x, world.z);
    const sector = getSectorName(clickLL.lat, clickLL.lng);
    const label = road ? `${road} · ${sector}` : sector;
    setSelected({
      kind: 'custom',
      title: label,
      subtitle: 'Punto GPS fijado sobre cartografía 1:1 de Caldas',
      lat: clickLL.lat,
      lng: clickLL.lng,
    });
    onSelectDestination(clickLL, label);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 1.18 : 0.85);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col text-[#f4f1ea] select-none"
      style={{ backgroundColor: '#090d14' }}
    >
      {/* TOP GTA PAUSE HEADER */}
      <div className="flex items-center justify-between gap-3 px-6 py-3 border-b border-white/10 bg-[#0d131d]">
        <div className="flex items-center gap-4 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <Compass className="w-5 h-5 text-amber-400" />
            <div>
              <div className="text-base font-black tracking-wider uppercase leading-none">
                CALDAS · MAPA TÁCTICO 1:1
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                Cartografía offline de 1,782 edificaciones y vías reales · Clic para fijar ruta GPS
              </div>
            </div>
          </div>

          {/* GTA Tabs */}
          <div className="flex items-center gap-1 ml-2">
            <button
              type="button"
              onClick={() => setTab('map')}
              className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider rounded-sm cursor-pointer transition-colors ${
                tab === 'map'
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              Mapa Táctico
            </button>
            <button
              type="button"
              onClick={() => setTab('missions')}
              className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider rounded-sm cursor-pointer transition-colors ${
                tab === 'missions'
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              Misiones ({missions.filter((m) => m.status !== 'completed').length})
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Offline Theme Toggle: Táctico GTA vs Topográfico */}
          <button
            type="button"
            onClick={() => setTheme((prev) => (prev === 'tactical' ? 'topo' : 'tactical'))}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-bold uppercase tracking-wide cursor-pointer"
            title="Cambiar estilo visual del mapa offline"
          >
            <Layers className="w-3.5 h-3.5 text-amber-400" />
            <span>{theme === 'tactical' ? 'Táctico GTA' : 'Topográfico'}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-rose-600/90 hover:bg-rose-500 text-xs font-bold uppercase tracking-wide cursor-pointer"
          >
            <X className="w-4 h-4" />
            <span>Volver</span>
          </button>
        </div>
      </div>

      {/* BODY: FULL INTERACTIVE OFFLINE CANVAS + GTA RIGHT LEGEND */}
      <div className="flex-1 flex flex-row min-h-0">
        {/* LEFT / MAIN OFFLINE VECTOR MAP CANVAS */}
        <div className="relative flex-1 min-h-0 overflow-hidden">
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onWheel={handleWheel}
            className="w-full h-full block cursor-grab active:cursor-grabbing"
          />

          {/* Map Zoom & Center Controls */}
          <div className="absolute top-3 left-3 flex flex-col gap-1.5">
            <button
              type="button"
              onClick={() => adjustZoom(1.3)}
              className="w-9 h-9 rounded-sm bg-[#0d131d]/90 hover:bg-[#1a2436] border border-white/15 flex items-center justify-center cursor-pointer"
              aria-label="Acercar mapa"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(0.76)}
              className="w-9 h-9 rounded-sm bg-[#0d131d]/90 hover:bg-[#1a2436] border border-white/15 flex items-center justify-center cursor-pointer"
              aria-label="Alejar mapa"
            >
              <Minus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => focusOnLatLng(playerPos.lat, playerPos.lng, 1.35)}
              className="w-9 h-9 rounded-sm bg-[#0d131d]/90 hover:bg-[#1a2436] border border-amber-400/40 text-amber-400 flex items-center justify-center cursor-pointer"
              aria-label="Centrar en mi posición"
              title="Centrar en mi posición"
            >
              <Crosshair className="w-4 h-4" />
            </button>
          </div>

          {/* Active Waypoint Bar */}
          {activeWaypoint && (
            <div className="absolute top-3 right-3 flex items-center gap-2 px-3 py-1.5 rounded-sm bg-[#0d131d]/95 border border-purple-400/50 text-xs shadow-lg">
              <Navigation className="w-3.5 h-3.5 text-purple-400 shrink-0" />
              <span className="font-bold text-purple-200 max-w-[200px] truncate">
                GPS: {activeWaypoint.label}
              </span>
              <span className="font-mono-num text-purple-300">
                {Math.round(haversineMeters(playerPos, activeWaypoint))} m
              </span>
              <button
                type="button"
                onClick={onClearDestination}
                className="ml-1 text-slate-400 hover:text-white cursor-pointer"
                aria-label="Quitar destino GPS"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* RIGHT GTA LEGEND & INSPECTOR */}
        <aside className="w-[330px] border-l border-white/10 bg-[#0d131d] flex flex-col min-h-0">
          {tab === 'map' ? (
            <>
              {/* Selected Target Card */}
              {selected && (
                <div className="p-3.5 border-b border-white/10 bg-amber-500/10">
                  <div className="text-[10px] font-bold uppercase tracking-widest text-amber-400">
                    {selected.kind === 'mission'
                      ? 'Misión Seleccionada'
                      : selected.kind === 'place'
                        ? 'Lugar de Caldas'
                        : 'Destino GPS 1:1'}
                  </div>
                  <div className="text-sm font-black text-white mt-0.5">{selected.title}</div>
                  <div className="text-xs text-slate-300 mt-0.5">{selected.subtitle}</div>
                  <div className="flex items-center gap-2 mt-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectDestination({ lat: selected.lat, lng: selected.lng }, selected.title);
                        onClose();
                      }}
                      className="flex-1 py-1.5 px-2.5 rounded-sm bg-purple-600 hover:bg-purple-500 text-xs font-bold uppercase tracking-wide cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <Navigation className="w-3.5 h-3.5" />
                      Fijar Ruta GPS
                    </button>
                    {selected.missionId && onLaunchMission && (
                      <button
                        type="button"
                        onClick={() => {
                          onLaunchMission(selected.missionId!);
                          onClose();
                        }}
                        className="py-1.5 px-2.5 rounded-sm bg-emerald-600 hover:bg-emerald-500 text-xs font-bold uppercase tracking-wide cursor-pointer"
                      >
                        Iniciar
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Layer Filters */}
              <div className="p-3 border-b border-white/10 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowMissions((v) => !v)}
                  className={`px-2.5 py-1 rounded-sm text-[11px] font-bold border cursor-pointer ${
                    showMissions
                      ? 'bg-amber-400/20 border-amber-400/60 text-amber-300'
                      : 'bg-white/5 border-white/10 text-slate-400'
                  }`}
                >
                  Misiones
                </button>
                <button
                  type="button"
                  onClick={() => setShowPlaces((v) => !v)}
                  className={`px-2.5 py-1 rounded-sm text-[11px] font-bold border cursor-pointer ${
                    showPlaces
                      ? 'bg-sky-400/20 border-sky-400/60 text-sky-300'
                      : 'bg-white/5 border-white/10 text-slate-400'
                  }`}
                >
                  Lugares ({mergedPlaces.length})
                </button>
                <button
                  type="button"
                  onClick={() => setShowVehicles((v) => !v)}
                  className={`px-2.5 py-1 rounded-sm text-[11px] font-bold border cursor-pointer ${
                    showVehicles
                      ? 'bg-emerald-400/20 border-emerald-400/60 text-emerald-300'
                      : 'bg-white/5 border-white/10 text-slate-400'
                  }`}
                >
                  Tráfico
                </button>
              </div>

              {/* Search Real Caldas Places */}
              <div className="p-3 border-b border-white/10">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    placeholder="Buscar lugar o calle en Caldas..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs rounded-sm bg-[#141c2a] border border-white/10 text-white placeholder:text-slate-500 focus:outline-none focus:border-amber-400/60"
                  />
                </div>
              </div>

              {/* Real Caldas Landmarks Directory */}
              <div className="flex-1 overflow-y-auto divide-y divide-white/5">
                {filteredPlaces.map((p) => {
                  const distM = Math.round(haversineMeters(playerPos, p));
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        focusOnLatLng(p.lat, p.lng, 1.8);
                        setSelected({
                          kind: 'place',
                          title: p.name,
                          subtitle: `${p.category} · ${p.address}`,
                          lat: p.lat,
                          lng: p.lng,
                        });
                        onSelectDestination({ lat: p.lat, lng: p.lng }, p.name);
                      }}
                      className="w-full text-left px-3.5 py-2.5 hover:bg-white/5 transition-colors cursor-pointer flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-slate-100 truncate flex items-center gap-1.5">
                          <MapPin className="w-3 h-3 text-sky-400 shrink-0" />
                          <span className="truncate">{p.name}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 truncate pl-4.5">
                          {p.category} · {p.address}
                        </div>
                      </div>
                      <span className="font-mono-num text-[11px] text-slate-400 shrink-0">
                        {distM} m
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
              {missions.map((m) => {
                const isDone = m.status === 'completed';
                const isActive = m.status === 'active';
                return (
                  <div
                    key={m.id}
                    className={`p-3 rounded-sm border ${
                      isActive
                        ? 'border-emerald-400/60 bg-emerald-500/10'
                        : isDone
                          ? 'border-white/10 bg-white/5 opacity-60'
                          : 'border-white/10 bg-[#131b29]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-black text-white flex items-center gap-1.5">
                          <Flag
                            className={`w-3.5 h-3.5 shrink-0 ${
                              isActive ? 'text-emerald-400' : 'text-amber-400'
                            }`}
                          />
                          <span className="truncate">{m.title}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          {m.pickupName} → {m.targetName}
                        </div>
                      </div>
                      <span className="font-mono-num text-xs font-bold text-emerald-400 shrink-0">
                        +${m.rewardCash}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 mt-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setTab('map');
                          focusOnLatLng(m.pickupLat, m.pickupLng, 1.7);
                        }}
                        className="px-2.5 py-1 rounded-sm bg-white/10 hover:bg-white/15 text-[11px] font-bold cursor-pointer"
                      >
                        Ver en Mapa
                      </button>
                      {!isDone && onLaunchMission && (
                        <button
                          type="button"
                          onClick={() => {
                            onLaunchMission(m.id);
                            onClose();
                          }}
                          className="flex-1 py-1 px-2.5 rounded-sm bg-amber-400 hover:bg-amber-300 text-slate-950 text-[11px] font-black uppercase tracking-wide cursor-pointer"
                        >
                          {isActive ? 'En curso' : 'Iniciar Misión'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
