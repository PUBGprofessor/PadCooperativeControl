import { describe, expect, it, vi } from 'vitest';
import { createRequestId } from './requestId';

describe('createRequestId', () => {
  it('uses native randomUUID when available', () => {
    const randomUUID = vi.fn(() => 'native-uuid');
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes);

    expect(createRequestId({ randomUUID, getRandomValues })).toBe('native-uuid');
    expect(randomUUID).toHaveBeenCalledOnce();
    expect(getRandomValues).not.toHaveBeenCalled();
  });

  it('creates a UUID v4 using getRandomValues when randomUUID is unavailable', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0);
      return bytes;
    });

    const requestId = createRequestId({ getRandomValues });

    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(getRandomValues).toHaveBeenCalledOnce();
  });
});
