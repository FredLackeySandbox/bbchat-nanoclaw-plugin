import { describe, expect, it } from 'vitest';

import './index.js';
import { getChannelDefaults, getRegisteredChannelNames } from './channel-registry.js';

describe('bbchat channel registration', () => {
  it('registers bbchat via the channels barrel with declared defaults', () => {
    expect(getRegisteredChannelNames()).toContain('bbchat');
    const defaults = getChannelDefaults('bbchat');
    expect(defaults.mentions).toBe('platform');
    expect(defaults.dm.threads).toBe(true);
    expect(defaults.group.threads).toBe(true);
  });
});
