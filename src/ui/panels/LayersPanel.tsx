import { basemap, BASEMAPS, buildingColours, type BasemapId } from '@/map/types';
import { useApp, useAppState } from '../context';
import { Button, Panel, Section, Segmented, Toggle } from '../kit';

export function LayersPanel() {
  const app = useApp();
  const { settings, kind, failed, layer, terrainOk, streetsOk } = useAppState((s) => ({ settings: s.settings, kind: s.mapKind, failed: s.basemapFailed, layer: s.layer, terrainOk: s.terrainOk, streetsOk: s.streetsOk }));
  const { ion, google } = app.keys;
  const { own } = basemap(settings.basemap);
  const colours = buildingColours(settings.basemap);
  return (
    <Panel side="left" title="Layers" onClose={() => app.setPanel(null)}>
      <Section title="Base map">
        <div className="choices" role="radiogroup" aria-label="Base map">
          {(Object.keys(BASEMAPS) as BasemapId[]).map((id) => {
            const { key, label, detail } = basemap(id);
            const keyed = !key || !!ion || (key === 'google' && !!google);
            const off = !!key && (!keyed || kind !== 'globe');
            return (
              <label key={id} className={`choice ${settings.basemap === id ? 'on' : ''} ${off ? 'disabled' : ''}`}>
                <input type="radio" name="basemap" checked={settings.basemap === id} disabled={off} onChange={() => app.updateSettings({ basemap: id })} />
                <span className={`swatch swatch-${id}`} aria-hidden />
                <span>
                  <b>{label}</b>
                  <small>{off ? (keyed ? 'Available on the globe only' : key === 'google' ? 'Real photographed buildings. Needs your own Google or Cesium key: see Settings' : 'Unavailable: add your own Cesium ion token in Settings') : detail}</small>
                </span>
              </label>
            );
          })}
        </div>
        {failed && (
          <div className="hint warn">
            {BASEMAPS[settings.basemap].label} tiles are not loading.{' '}
            <Button onClick={() => app.updateSettings({ basemap: 'map' })}>Use Map</Button>
          </div>
        )}
        {own && own !== 'photo' && !terrainOk && <p className="hint warn">Elevation is not loading, so land is drawn without relief.</p>}
        {own && !streetsOk && <p className="hint warn">Streets are not loading right now.</p>}
      </Section>
      <Section title="On the map">
        <Toggle label="3D buildings" hint={layer.error ?? (layer.tooFar ? 'They appear when you zoom in to street level' : `${layer.shown.toLocaleString('en')} in view`)} checked={settings.buildings} onChange={(buildings) => app.updateSettings({ buildings })} />
        <Toggle label="Terrain" hint={kind === 'globe' ? 'Raises mountains on the globe' : 'Only on the 3D globe'} checked={settings.terrain} disabled={kind !== 'globe'} onChange={(terrain) => app.updateSettings({ terrain })} />
        <Toggle label="Place names" hint="Countries, cities and towns" checked={settings.labels} onChange={(labels) => app.updateSettings({ labels })} />
        <dl className="legend">
          <dt><i className="key" style={{ background: colours.known }} /></dt><dd>Height recorded</dd>
          <dt><i className="key" style={{ background: colours.guessed }} /></dt><dd>Height estimated or unknown</dd>
        </dl>
      </Section>
      <Section title="Under 3D areas">
        <Segmented label="Ground of 3D areas" hideLabel value={settings.ground} options={[{ value: 'auto', label: 'Photo or map' }, { value: 'map', label: 'Map' }, { value: 'plain', label: 'Plain' }]} onChange={(ground) => app.updateSettings({ ground })} />
        <p className="small">Where a country publishes sharp aerial photos, they cover the ground and the roofs. Elsewhere the street map does.</p>
      </Section>
      <Section title="Map view">
        <Segmented label="Kind of map" hideLabel value={settings.map === 'auto' ? (kind ?? 'globe') : settings.map} options={[{ value: 'globe', label: 'Globe' }, { value: 'flat', label: 'Flat' }, { value: 'basic', label: '2D' }]} onChange={(map) => app.updateSettings({ map })} />
        {!app.hints.webgl && <p className="hint">This browser has no 3D graphics, so only the 2D map is available.</p>}
      </Section>
    </Panel>
  );
}
