/** Match the runtime range for the locked stock Pi SDK dependencies. */
export function supportsStockSdk(version: string): boolean {
 const [major = 0, minor = 0] = version.split(".").map(Number);
 return major > 23 || (major === 23 && minor >= 8) || (major === 22 && minor >= 19);
}
