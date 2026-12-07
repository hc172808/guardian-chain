import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTERNAL_CHAINS } from '@/config/bridgeChains';

const bridgeConfigStore = vi.hoisted(() => ({
  row: null as { configValue?: unknown; config_value?: unknown } | null,
  saved: null as { config_key: string; config_value: Record<string, boolean>; updated_at: string } | null,
}));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: bridgeConfigStore.row, error: null }),
        }),
      }),
      upsert: async (value: { config_key: string; config_value: Record<string, boolean>; updated_at: string }) => {
        bridgeConfigStore.saved = value;
        return { error: null };
      },
    }),
  },
}));

import { saveBridgeNetworkConfig, useBridgeNetworks } from '@/hooks/useBridgeNetworks';

describe('bridge network configuration persistence', () => {
  beforeEach(() => {
    bridgeConfigStore.row = null;
    bridgeConfigStore.saved = null;
  });

  it('keeps a disabled network disabled after saving and loading the API camelCase response', async () => {
    const disabledNetwork = EXTERNAL_CHAINS[0].id;
    const savedConfig = Object.fromEntries(EXTERNAL_CHAINS.map(chain => [chain.id, chain.id !== disabledNetwork]));

    await saveBridgeNetworkConfig(savedConfig);
    expect(bridgeConfigStore.saved).toMatchObject({ config_value: savedConfig });

    // API-backed admin_config reads return configValue rather than config_value.
    bridgeConfigStore.row = { configValue: bridgeConfigStore.saved.config_value };
    const { result } = renderHook(() => useBridgeNetworks());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.config[disabledNetwork]).toBe(false);
    expect(result.current.enabledChains.map(chain => chain.id)).not.toContain(disabledNetwork);
    expect(result.current.enabledChains).toHaveLength(EXTERNAL_CHAINS.length - 1);

    // A subsequent refresh (including a new page/session loading this value) preserves it.
    await act(async () => {
      await result.current.refetch();
    });
    expect(result.current.config[disabledNetwork]).toBe(false);
    expect(result.current.enabledChains.map(chain => chain.id)).not.toContain(disabledNetwork);
  });

  it('continues to accept legacy snake_case config rows and keeps defaults for missing config', async () => {
    const disabledNetwork = EXTERNAL_CHAINS[0].id;
    bridgeConfigStore.row = { config_value: { [disabledNetwork]: false } };

    const { result, rerender } = renderHook(() => useBridgeNetworks());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.config[disabledNetwork]).toBe(false);
    expect(result.current.enabledChains.map(chain => chain.id)).not.toContain(disabledNetwork);

    bridgeConfigStore.row = null;
    await act(async () => {
      await result.current.refetch();
    });
    rerender();
    expect(result.current.config).toEqual(Object.fromEntries(EXTERNAL_CHAINS.map(chain => [chain.id, true])));
    expect(result.current.enabledChains).toHaveLength(EXTERNAL_CHAINS.length);
  });
});
