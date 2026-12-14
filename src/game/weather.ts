import type { WeatherState, WeatherType } from './types';

export const WEATHER_LABELS: Record<WeatherType, string> = {
  clear: 'Despejado · Sol del Valle',
  rain: 'Lluvia · Brisa de Aburrá',
  storm: 'Tormenta Eléctrica',
  fog: 'Neblina de Montaña',
  night: 'Noche en Caldas',
};

const WEATHER_ORDER: WeatherType[] = ['clear', 'rain', 'storm', 'fog', 'night'];

export function createInitialWeather(): WeatherState {
  return {
    current: 'clear',
    next: 'clear',
    blend: 1,
    cycleTimer: 48,
    lightningFlash: 0,
    nextLightningDelay: 6,
  };
}

export function cycleWeather(w: WeatherState): WeatherState {
  const base = w.next;
  const idx = WEATHER_ORDER.indexOf(base);
  const next = WEATHER_ORDER[(idx + 1) % WEATHER_ORDER.length];
  return {
    ...w,
    current: base,
    next,
    blend: base === next ? 1 : 0,
    cycleTimer: 55,
    lightningFlash: next === 'storm' ? 0.85 : 0,
    nextLightningDelay: 4.5,
  };
}

export function stepWeather(
  w: WeatherState,
  dt: number
): { thunderTriggered: boolean } {
  let thunderTriggered = false;

  if (w.current !== w.next) {
    w.blend = Math.min(1, w.blend + dt * 0.85);
    if (w.blend >= 1) {
      w.current = w.next;
    }
  } else {
    w.cycleTimer -= dt;
    if (w.cycleTimer <= 0) {
      const idx = WEATHER_ORDER.indexOf(w.current);
      w.next = WEATHER_ORDER[(idx + 1) % WEATHER_ORDER.length];
      w.blend = 0;
      w.cycleTimer = 55;
    }
  }

  if (w.lightningFlash > 0) {
    w.lightningFlash = Math.max(0, w.lightningFlash - dt * 2.6);
  }

  if (w.current === 'storm' || w.next === 'storm') {
    w.nextLightningDelay -= dt;
    if (w.nextLightningDelay <= 0) {
      w.lightningFlash = 0.9 + Math.random() * 0.35;
      w.nextLightningDelay = 4.5 + Math.random() * 7.5;
      thunderTriggered = true;
    }
  }

  return { thunderTriggered };
}

export function getWeatherModifiers(w: WeatherState): {
  gripMultiplier: number;
  headlightsOn: boolean;
  visibility: number;
} {
  const active = w.blend > 0.5 ? w.next : w.current;
  switch (active) {
    case 'clear':
      return { gripMultiplier: 1.0, headlightsOn: false, visibility: 1.0 };
    case 'rain':
      return { gripMultiplier: 0.78, headlightsOn: true, visibility: 0.72 };
    case 'storm':
      return { gripMultiplier: 0.68, headlightsOn: true, visibility: 0.54 };
    case 'fog':
      return { gripMultiplier: 0.88, headlightsOn: true, visibility: 0.48 };
    case 'night':
      return { gripMultiplier: 0.96, headlightsOn: true, visibility: 0.64 };
  }
}
