import type { MapReply, MapRequest } from '@/map/MapWorkers';
import { TileMaker } from '@/map/tileMaker';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let maker: TileMaker;
const running = new Map<number, AbortController>();

scope.onmessage = async ({ data }: MessageEvent<MapRequest>) => {
  if (data.do === 'start') {
    maker = new TileMaker(data.config);
    void maker.warm().catch(() => undefined);
    return;
  }
  if (data.do === 'cancel') return running.get(data.id)?.abort();
  const { id } = data;
  const abort = new AbortController();
  running.set(id, abort);
  const send = (reply: MapReply, transfer: Transferable[] = []) => scope.postMessage(reply, transfer);
  try {
    if (data.do === 'heightmap') {
      const value = await maker.heightmap(data.tile, data.size);
      send({ id, value }, [value.buffer as ArrayBuffer]);
    } else if (data.do === 'picture') {
      const value = await maker.picture(data.tile, data.style, data.size, data.flip, abort.signal);
      send({ id, value }, [value.image]);
    } else if (data.do === 'sample') send({ id, value: await maker.sample(data.points) });
    else {
      await maker.prepare(data.at);
      send({ id, value: null });
    }
  } catch (error) {
    send({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    running.delete(id);
  }
};
