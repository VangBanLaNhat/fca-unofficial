"use strict";

const {
  snapshotAppState,
  notifyAppStateChanged
} = require("../../../../src/utils/base-parts/network");

function makeJar(cookies) {
  return {
    getCookies: jest.fn(function (url) {
      return url === "https://www.facebook.com" ? cookies : [];
    })
  };
}

function cookie(key, value) {
  return { key: key, value: value, domain: ".facebook.com", path: "/" };
}

describe("appState change notification", () => {
  it("snapshots are stable until a cookie value rotates", () => {
    const jar = makeJar([cookie("c_user", "1"), cookie("xs", "a")]);
    const first = snapshotAppState(jar);
    expect(snapshotAppState(jar)).toBe(first);

    jar.getCookies.mockImplementation(function (url) {
      return url === "https://www.facebook.com"
        ? [cookie("c_user", "1"), cookie("xs", "rotated")]
        : [];
    });
    expect(snapshotAppState(jar)).not.toBe(first);
  });

  it("notifies listeners once per actual change", () => {
    const jar = makeJar([cookie("c_user", "1"), cookie("xs", "a")]);
    const listener = jest.fn();
    const ctx = { appStateChangeListeners: [listener], appStateSnapshot: undefined };

    notifyAppStateChanged(jar, ctx);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toEqual([
      expect.objectContaining({ key: "c_user", value: "1" }),
      expect.objectContaining({ key: "xs", value: "a" })
    ]);

    notifyAppStateChanged(jar, ctx);
    expect(listener).toHaveBeenCalledTimes(1);

    jar.getCookies.mockImplementation(function (url) {
      return url === "https://www.facebook.com"
        ? [cookie("c_user", "1"), cookie("xs", "rotated")]
        : [];
    });
    notifyAppStateChanged(jar, ctx);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("does nothing without listeners or ctx", () => {
    const jar = makeJar([cookie("c_user", "1")]);
    expect(() => notifyAppStateChanged(jar, null)).not.toThrow();
    expect(() => notifyAppStateChanged(jar, {})).not.toThrow();
    expect(() =>
      notifyAppStateChanged(jar, { appStateChangeListeners: [] })
    ).not.toThrow();
  });

  it("a throwing listener does not break the others", () => {
    const jar = makeJar([cookie("c_user", "1")]);
    const good = jest.fn();
    const ctx = {
      appStateChangeListeners: [
        function () {
          throw new Error("boom");
        },
        good
      ],
      appStateSnapshot: undefined
    };
    expect(() => notifyAppStateChanged(jar, ctx)).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });
});
