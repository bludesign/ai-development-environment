import { describe, expect, test } from "vitest";

import { AsyncEventBus } from "./event-bus";

describe("AsyncEventBus", () => {
  test("orders events across topics and releases each subscription on return", async () => {
    const bus = new AsyncEventBus();
    const shared = bus.iterate("first");
    const events = bus.iterate(["first", "second"]);
    bus.publish("second", 1);
    bus.publish("first", 2);
    expect((await events.next()).value).toBe(1);
    expect((await events.next()).value).toBe(2);

    const pending = events.next();
    await events.return?.();
    expect((await pending).done).toBe(true);
    expect((await shared.next()).value).toBe(2);
    await shared.return?.();
    const subscribers = (
      bus as unknown as { subscribers: Map<string, Set<unknown>> }
    ).subscribers;
    expect(subscribers.size).toBe(0);
  });

  test("removes an empty topic after its last iterator closes", async () => {
    const bus = new AsyncEventBus();
    const iterator = bus.iterate("job.test.changed");

    await iterator.return?.();

    const subscribers = (
      bus as unknown as { subscribers: Map<string, Set<unknown>> }
    ).subscribers;
    expect(subscribers.size).toBe(0);
  });
});
