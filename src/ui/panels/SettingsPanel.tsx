import { useEffect, useState } from 'react';
import { CATEGORIES } from '@/core/types';
import { drawsInSoftware } from '@/quality/RenderingQualityManager';
import { DEFAULT_ASSUMPTIONS } from '@/reconstruction/assumptions';
import { title } from '../BuildingPanel';
import { useApp, useAppState } from '../context';
import { Button, NumberField, Panel, Section, Segmented, Slider, TextField, Toggle } from '../kit';

const QUALITY = { low: 'Small textures, no shadows, 30 frames a second. Easy on battery.', balanced: 'Shadows and detailed windows nearby.', high: 'Longer views, soft contact shadows, more lamps.' } as const;

export function SettingsPanel() {
  const app = useApp();
  const { settings: s, quality } = useAppState((x) => ({ settings: x.settings, quality: x.quality }));
  const [usage, setUsage] = useState<{ used: number; quota: number } | null>(null);
  const [cached, setCached] = useState<number | null>(null);
  const [token, setToken] = useState(s.ionToken);
  const [google, setGoogle] = useState(s.googleKey);
  const saveKeys = () => {
    const [ionToken, googleKey] = [token.trim(), google.trim()];
    const ion = ionToken || app.config.ionToken;
    const lost = (s.basemap === 'ion' && !ion) || (s.basemap === 'photoreal' && !ion && !(googleKey || app.config.googleKey));
    app.updateSettings({ ionToken, googleKey, ...(lost ? { basemap: 'map' as const } : {}) });
  };
  const measure = () => {
    void app.storage.usage().then(setUsage);
    void app.services.cache.size().then(setCached);
  };
  useEffect(measure, [app]);
  const a = s.assumptions;
  return (
    <Panel side="left" title="Settings" onClose={() => app.setPanel(null)}>
      <Section title="Picture quality">
        <Segmented label="Quality" hideLabel value={s.quality} options={[{ value: 'auto', label: 'Automatic' }, { value: 'low', label: 'Low' }, { value: 'balanced', label: 'Balanced' }, { value: 'high', label: 'High' }]} onChange={(quality) => app.updateSettings({ quality })} />
        <p className="small" data-testid="quality-now">
          {s.quality === 'auto' ? `Now running ${quality.profile.name}. ` : ''}
          {QUALITY[quality.profile.name]} Resolution {Math.round(quality.pixelRatio * 100)}%{quality.fps ? `, about ${quality.fps} frames a second` : ''}.
        </p>
        {drawsInSoftware(app.hints) && (
          <p className="hint warn">This browser is not using the graphics card, so 3D will be slow. Turn on “graphics acceleration” (or “hardware acceleration”) in the browser's own settings and restart it.</p>
        )}
        {!app.hints.webgl && <p className="hint warn">3D graphics are not available in this browser. The map and plans work in 2D.</p>}
      </Section>
      <Section title="Building data">
        <Segmented label="Ask first" value={s.provider} options={[{ value: 'overture', label: 'Overture Maps' }, { value: 'overpass', label: 'Live OpenStreetMap' }]} onChange={(provider) => app.updateSettings({ provider })} />
        <p className="small">{s.provider === 'overture' ? 'Monthly releases that combine OpenStreetMap with other open datasets. Fast.' : 'Edits from minutes ago, from volunteer-run Overpass servers. Slower, and limited to small areas.'} If one doesn’t answer, the other is tried.</p>
      </Section>
      <Section title="Assumptions" open={false}>
        <p className="small">Used only where the data is silent, and always marked “Assumed”. New areas use these values.</p>
        {CATEGORIES.map((c) => (
          <div className="pair labelled" key={c}>
            <b>{title(c)}</b>
            <NumberField label="Floor height" unit="m" value={a.categories[c].floorHeight} min={2.2} max={12} onCommit={(floorHeight) => app.updateSettings({ assumptions: { ...a, categories: { ...a.categories, [c]: { ...a.categories[c], floorHeight } } } })} />
            <NumberField label="Floors" value={a.categories[c].floors} min={1} max={60} step={1} digits={0} onCommit={(floors) => app.updateSettings({ assumptions: { ...a, categories: { ...a.categories, [c]: { ...a.categories[c], floors: Math.round(floors) } } } })} />
          </div>
        ))}
        <NumberField label="Roof pitch" unit="°" value={a.roofPitchDeg} min={5} max={60} step={1} digits={0} onCommit={(roofPitchDeg) => app.updateSettings({ assumptions: { ...a, roofPitchDeg } })} />
        <Button onClick={() => app.updateSettings({ assumptions: DEFAULT_ASSUMPTIONS })}>Use the defaults</Button>
      </Section>
      <Section title="Walking" open={false}>
        <Slider label="Look speed" value={s.sensitivity} min={0.3} max={3} step={0.1} format={(v) => `${v.toFixed(1)}×`} onCommit={(sensitivity) => app.updateSettings({ sensitivity })} />
        <Toggle label="Invert up and down" checked={s.invertY} onChange={(invertY) => app.updateSettings({ invertY })} />
        <Toggle label="Doors open by themselves" checked={s.autoDoors} onChange={(autoDoors) => app.updateSettings({ autoDoors })} />
        <Segmented label="On-screen stick" value={s.joystick} options={[{ value: 'auto', label: 'On touch screens' }, { value: 'on', label: 'Always' }, { value: 'off', label: 'Never' }]} onChange={(joystick) => app.updateSettings({ joystick })} />
      </Section>
      <Section title="Storage">
        <p className="small">{cached !== null && `${(cached / 1e6).toFixed(0)} MB of map data is kept for faster, offline use. `}{usage && `This site uses ${(usage.used / 1e6).toFixed(0)} MB in total.`}</p>
        <Button onClick={() => void app.clearCache().then(measure)}>Clear map data</Button>
      </Section>
      <Section title="Photoreal cities" open={false}>
        <p className="small">
          Optional. Open data has no photos of facades. Google does, for many cities, and shows them to anyone with a key: either a Google key with the Map Tiles API switched on, or a Cesium ion token. Both have a free allowance; check their current terms.
          Keys stay in this browser and go only to the company that issued them.
        </p>
        <TextField label="Google Map Tiles key" value={google} onChange={setGoogle} placeholder={app.config.googleKey ? 'Set by this site' : 'None'} />
        <TextField label="Cesium ion token" value={token} onChange={setToken} placeholder={app.config.ionToken ? 'Set by this site' : 'None'} />
        <Button disabled={token.trim() === s.ionToken && google.trim() === s.googleKey} onClick={saveKeys}>Save keys</Button>
        {(app.keys.google || app.keys.ion) && s.basemap !== 'photoreal' && <Button onClick={() => app.updateSettings({ basemap: 'photoreal' })}>Show photoreal cities</Button>}
      </Section>
    </Panel>
  );
}
