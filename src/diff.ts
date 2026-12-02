export type DiffLine = { op: " " | "-" | "+"; text: string };

/** Line diff by longest common subsequence. Null when either side is over `limit` lines. */
export function lineDiff(a: string[], b: string[], limit = 2000): DiffLine[] | null {
	if (a.length > limit || b.length > limit) return null;
	// lcs[i][j] is the common length of a[i..] and b[j..].
	const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ op: " ", text: a[i++] });
			j++;
		} else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: "-", text: a[i++] });
		else out.push({ op: "+", text: b[j++] });
	}
	while (i < a.length) out.push({ op: "-", text: a[i++] });
	while (j < b.length) out.push({ op: "+", text: b[j++] });
	return out;
}
