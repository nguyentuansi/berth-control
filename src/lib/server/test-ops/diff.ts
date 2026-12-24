// A unified diff of two texts, for @berth/ui's DiffView (one hunk, LCS on lines).
export function unifiedDiff(a: string, b: string, aName: string, bName: string): string {
  const A = a.split('\n'), B = b.split('\n');
  const n = A.length, m = B.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push(' ' + A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push('-' + A[i++]);
    else out.push('+' + B[j++]);
  }
  while (i < n) out.push('-' + A[i++]);
  while (j < m) out.push('+' + B[j++]);
  return `--- a/${aName}\n+++ b/${bName}\n@@ -1,${n} +1,${m} @@\n${out.join('\n')}\n`;
}
