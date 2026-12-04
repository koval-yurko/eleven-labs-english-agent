import { createHash } from "node:crypto";

import type { Client } from "langsmith";
import type { ExampleCreate } from "langsmith/schemas";

/** An example the eval mirrors: `metadata.key` identifies it across runs. */
export type MirroredExample = ExampleCreate & { metadata: Record<string, unknown> & { key: string } };

/**
 * Make the dataset hold exactly `examples`: add new ones, update changed ones in place (by a hash of
 * inputs, outputs and split), remove ones no longer in the set (a turn the rules now reject). The dataset
 * mirrors what the database holds today; the database is the source.
 */
export async function mirrorDataset(
  client: Client,
  datasetName: string,
  description: string,
  examples: MirroredExample[],
): Promise<{ id: string; added: number; replaced: number; removed: number; unchanged: number }> {
  const hashOf = (e: Pick<ExampleCreate, "inputs" | "outputs" | "split">) =>
    createHash("sha256").update(JSON.stringify([e.inputs, e.outputs, e.split])).digest("hex").slice(0, 16);
  const dataset = (await client.hasDataset({ datasetName }))
    ? await client.readDataset({ datasetName })
    : await client.createDataset(datasetName, { description });

  const existing = new Map<string, { id: string; hash: unknown }>();
  for await (const ex of client.listExamples({ datasetId: dataset.id })) {
    existing.set(String(ex.metadata?.key), { id: ex.id, hash: ex.metadata?.hash });
  }
  const wanted = new Map(examples.map((e) => [e.metadata.key, { ...e, metadata: { ...e.metadata, hash: hashOf(e) } }]));
  // A changed example is updated in place, so its id stays and earlier experiments still point at it.
  const removed = [...existing].filter(([key]) => !wanted.has(key));
  const changed = [...existing].filter(([key, ex]) => wanted.has(key) && wanted.get(key)!.metadata.hash !== ex.hash);
  const fresh = [...wanted.values()].filter((e) => !existing.has(e.metadata.key));
  if (removed.length) await client.deleteExamples(removed.map(([, ex]) => ex.id));
  if (changed.length) {
    await client.updateExamples(
      changed.map(([key, ex]) => {
        const e = wanted.get(key)!;
        return { id: ex.id, dataset_id: dataset.id, inputs: e.inputs, outputs: e.outputs, split: e.split, metadata: e.metadata };
      }),
    );
  }
  if (fresh.length) await client.createExamples(fresh.map((e) => ({ ...e, dataset_id: dataset.id })));
  return {
    id: dataset.id,
    added: fresh.length,
    replaced: changed.length,
    removed: removed.length,
    unchanged: existing.size - removed.length - changed.length,
  };
}
