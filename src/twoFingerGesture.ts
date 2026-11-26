export type GesturePoint = { x: number; y: number };
export type TwoFingerGestureMode = 'undecided' | 'pan' | 'zoom';
export type RemainingPointer = { pointerType: string; button: number };

const MIN_PINCH_INTENT_PX = 12;
const MIN_PAN_INTENT_PX = 6;
const INTENT_DOMINANCE_RATIO = 1.25;

export function gestureForRemainingPointer(pointer?: RemainingPointer): 'rotate' | 'pan' | undefined {
  if (!pointer) return undefined;
  return pointer.pointerType === 'mouse' && pointer.button === 2 ? 'pan' : 'rotate';
}

export function classifyTwoFingerGesture(
  currentMode: TwoFingerGestureMode,
  startDistance: number,
  currentDistance: number,
  startCenter: GesturePoint,
  currentCenter: GesturePoint,
): TwoFingerGestureMode {
  if (currentMode !== 'undecided') return currentMode;

  const distanceMovement = Math.abs(currentDistance - startDistance);
  const centerMovement = Math.hypot(currentCenter.x - startCenter.x, currentCenter.y - startCenter.y);
  const pinchThreshold = Math.max(MIN_PINCH_INTENT_PX, startDistance * 0.08);

  if (distanceMovement >= pinchThreshold && distanceMovement > centerMovement * INTENT_DOMINANCE_RATIO) {
    return 'zoom';
  }
  if (centerMovement >= MIN_PAN_INTENT_PX && centerMovement > distanceMovement * INTENT_DOMINANCE_RATIO) {
    return 'pan';
  }
  return 'undecided';
}
