export const expectedUserIdHeader = "X-Expected-User-Id";

export function themeColors(pureBlack: boolean) {
  return [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    {
      media: "(prefers-color-scheme: dark)",
      color: pureBlack ? "#000000" : "#252525",
    },
  ];
}
