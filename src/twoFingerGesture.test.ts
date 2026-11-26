import { describe, expect, it } from 'vitest';
import { classifyTwoFingerGesture, gestureForRemainingPointer } from './twoFingerGesture';

describe('classifyTwoFingerGesture', () => {
  it('treats common spacing jitter as a two-finger pan when the center moves clearly', () => {
    expect(classifyTwoFingerGesture('undecided', 100, 107, { x: 0, y: 0 }, { x: 14, y: 0 })).toBe('pan');
  });

  it('waits for clear opposing finger movement before selecting pinch zoom', () => {
    expect(classifyTwoFingerGesture('undecided', 100, 118, { x: 0, y: 0 }, { x: 2, y: 1 })).toBe('zoom');
  });

  it('keeps small ambiguous movement undecided', () => {
    expect(classifyTwoFingerGesture('undecided', 100, 105, { x: 0, y: 0 }, { x: 3, y: 1 })).toBe('undecided');
  });

  it('keeps the selected mode stable for the rest of the two-finger gesture', () => {
    expect(classifyTwoFingerGesture('pan', 100, 140, { x: 0, y: 0 }, { x: 1, y: 1 })).toBe('pan');
    expect(classifyTwoFingerGesture('zoom', 100, 100, { x: 0, y: 0 }, { x: 30, y: 0 })).toBe('zoom');
  });

  it('returns the remaining touch to single-finger rotation after a pinch', () => {
    expect(gestureForRemainingPointer({ pointerType: 'touch', button: 0 })).toBe('rotate');
  });

  it('preserves right-mouse panning and clears the gesture when no pointer remains', () => {
    expect(gestureForRemainingPointer({ pointerType: 'mouse', button: 2 })).toBe('pan');
    expect(gestureForRemainingPointer({ pointerType: 'mouse', button: 0 })).toBe('rotate');
    expect(gestureForRemainingPointer()).toBeUndefined();
  });
});
