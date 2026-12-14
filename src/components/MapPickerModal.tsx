import React from 'react';
import type { CaldasPlace, CustomWaypoint, LatLng, SideMission, Vehicle } from '../game/types';
import { GtaMenuMap } from './GtaMenuMap';

interface MapPickerModalProps {
  open: boolean;
  playerPos: LatLng;
  playerHeading?: number;
  vehicles?: Vehicle[];
  places: CaldasPlace[];
  missions: SideMission[];
  activeWaypoint: CustomWaypoint | null;
  onClose: () => void;
  onSelectDestination: (dest: LatLng, label: string) => void;
  onClearDestination: () => void;
  onLaunchMission?: (missionId: string) => void;
}

export const MapPickerModal: React.FC<MapPickerModalProps> = ({
  open,
  playerPos,
  playerHeading = -Math.PI / 2,
  vehicles = [],
  places,
  missions,
  activeWaypoint,
  onClose,
  onSelectDestination,
  onClearDestination,
  onLaunchMission,
}) => {
  return (
    <GtaMenuMap
      open={open}
      playerPos={playerPos}
      playerHeading={playerHeading}
      vehicles={vehicles}
      places={places}
      missions={missions}
      activeWaypoint={activeWaypoint}
      onClose={onClose}
      onSelectDestination={onSelectDestination}
      onClearDestination={onClearDestination}
      onLaunchMission={onLaunchMission}
    />
  );
};
