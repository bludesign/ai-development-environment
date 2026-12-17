import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { AppearanceProvider } from "./appearance-provider";
import { AppearanceSettingsCard } from "./appearance-settings-card";

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(initialPureBlack = false) {
  const fetch = vi.fn<typeof window.fetch>();
  vi.stubGlobal("fetch", fetch);
  render(
    <AppearanceProvider userId="test-user" initialPureBlack={initialPureBlack}>
      <AppearanceSettingsCard />
    </AppearanceProvider>,
  );
  const toggle = screen.getByRole("switch", { name: "Pure Black" });
  return { fetch, toggle };
}

test("uses the server preference, then refreshes from other devices on focus", async () => {
  const { fetch, toggle } = setup(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fetch.mockResolvedValueOnce(Response.json({ pureBlack: false }));
  fireEvent.focus(window);
  await waitFor(() =>
    expect(toggle.getAttribute("aria-checked")).toBe("false"),
  );
  expect(
    new Headers(fetch.mock.calls[0][1]?.headers).get("X-Expected-User-Id"),
  ).toBe("test-user");
});

test("applies instantly, rolls back a failed write, and allows retry", async () => {
  const { fetch, toggle } = setup();
  const pending = Promise.withResolvers<Response>();
  fetch.mockReturnValueOnce(pending.promise);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.hasAttribute("disabled")).toBe(true);
  expect(fetch).toHaveBeenCalledWith(
    "/api/preferences/appearance",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ pureBlack: true }),
    }),
  );
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  expect(headers.get("X-Expected-User-Id")).toBe("test-user");
  expect(headers.get("Content-Type")).toBe("application/json");
  pending.resolve(new Response(null, { status: 500 }));
  await screen.findByRole("alert");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fetch.mockResolvedValueOnce(Response.json({ pureBlack: true }));
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a stale refresh cannot overwrite the user's change", async () => {
  const { fetch, toggle } = setup();
  const pending = Promise.withResolvers<Response>();
  fetch
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ pureBlack: true }));
  fireEvent.focus(window);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
  await act(async () => pending.resolve(Response.json({ pureBlack: false })));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});
