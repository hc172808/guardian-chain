import { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { EXTERNAL_CHAINS } from '@/config/bridgeChains';

const CONFIG_KEY = 'bridge_networks_enabled';

export type BridgeNetworkConfig = Record<string, boolean>;

const readSavedConfig = (row: unknown): BridgeNetworkConfig | null => {
  if (!row || typeof row !== 'object') return null;

  const value = (row as { configValue?: unknown; config_value?: unknown }).configValue
    ?? (row as { config_value?: unknown }).config_value;
  const parsedValue = typeof value === 'string'
    ? (() => {
        try {
          return JSON.parse(value);
        } catch {
          return null;
        }
      })()
    : value;

  return parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)
    ? parsedValue as BridgeNetworkConfig
    : null;
};

export const useBridgeNetworks = () => {
  const [config, setConfig] = useState<BridgeNetworkConfig>({});
  const [loading, setLoading] = useState(true);

  const fetchConfig = useCallback(async () => {
    setLoading(true);
    const { data } = await supabase
      .from('admin_config')
      .select('config_value')
      .eq('config_key', CONFIG_KEY)
      .maybeSingle();

    const savedConfig = readSavedConfig(data);
    if (savedConfig) {
      setConfig(savedConfig);
    } else {
      // Default: all enabled
      const defaults: BridgeNetworkConfig = {};
      EXTERNAL_CHAINS.forEach(c => { defaults[c.id] = true; });
      setConfig(defaults);
    }
    setLoading(false);
  }, []);

  useEffect(() => { fetchConfig(); }, [fetchConfig]);

  // Returns only the enabled chains (for display in bridge)
  const enabledChains = EXTERNAL_CHAINS.filter(c => config[c.id] !== false);

  return { config, enabledChains, loading, refetch: fetchConfig };
};

export const saveBridgeNetworkConfig = async (cfg: BridgeNetworkConfig) => {
  const { error } = await supabase
    .from('admin_config')
    .upsert({ config_key: CONFIG_KEY, config_value: cfg, updated_at: new Date().toISOString() }, { onConflict: 'config_key' });
  return error;
};
