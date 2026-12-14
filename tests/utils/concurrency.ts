import { availableParallelism } from "node:os";

/**
 * Runs `fn` over `items` with at most `limit` calls in flight and returns
 * each item paired with its result, in input order.
 *
 * For tests that spawn one CLI subprocess per item: every item still gets
 * its own process and its own assertions, but they no longer run one after
 * the other (#1008).
 */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	fn: (item: T) => Promise<R>,
	limit = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2))),
): Promise<Array<[T, R]>> {
	const results: Array<[T, R]> = [];
	// One iterator shared by every worker: each entry is taken exactly once.
	const entries = items.entries();
	const worker = async () => {
		for (const [index, item] of entries) {
			results[index] = [item, await fn(item)];
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	);
	return results;
}
