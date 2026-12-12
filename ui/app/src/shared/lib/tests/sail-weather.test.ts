import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSailWeatherCache,
  decodeWeatherPlace,
  forecastWeather,
  readSailWeather,
  tornadoWarning,
  watchSailWeather,
} from "../sail-weather";

const place = { name: "Berlin, Germany", latitude: 52.52, longitude: 13.4, country: "DE" };
const current = (code = 0, wind = 5, gusts = 8) => ({
  current: {
    time: new Date().toISOString(),
    weather_code: code,
    wind_speed_10m: wind,
    wind_gusts_10m: gusts,
  },
});
beforeEach(() => {
  clearSailWeatherCache();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("weather input and actual conditions", () => {
  it("rejects untrusted places and stale or unknown conditions", () => {
    expect(decodeWeatherPlace(JSON.stringify(place))).toEqual(place);
    for (const input of [
      "null",
      "bad",
      JSON.stringify({ ...place, latitude: 91 }),
      JSON.stringify({ ...place, country: "https://invalid" }),
    ])
      expect(decodeWeatherPlace(input)).toBeNull();
    expect(() =>
      forecastWeather({ current: { ...current().current, time: "1990-01-01T00:00" } }),
    ).toThrow();
    expect(() => forecastWeather(current(24))).toThrow();
    expect(() => forecastWeather({ current: { weather_code: 0 } })).toThrow();
  });
  it.each([
    [0, 5, "calm"],
    [0, 30, "wind"],
    [0, 450, "wind"],
    [63, 5, "rain"],
    [75, 5, "snow"],
    [95, 5, "storm"],
    [99, 5, "storm"],
  ])("maps code %s and wind %s without inventing tornadoes", (code, wind, kind) => {
    expect(forecastWeather(current(Number(code), Number(wind)))).toBe(kind);
  });
  it("requires a currently active actual NWS tornado warning", () => {
    const warning = {
      event: "Tornado Warning",
      status: "Actual",
      messageType: "Alert",
      onset: "2026-12-10T09:30:00Z",
      expires: "2026-12-10T10:30:00Z",
    };
    const data = (changes = {}) => ({ features: [{ properties: { ...warning, ...changes } }] });
    expect(tornadoWarning(data())).toBe(true);
    for (const change of [
      { status: "Test" },
      { messageType: "Cancel" },
      { event: "Tornado Watch" },
      { expires: "2026-12-10T09:59:00Z" },
      { onset: "2026-12-10T11:00:00Z" },
      { ends: "2026-12-10T09:59:00Z" },
    ])
      expect(tornadoWarning(data(change))).toBe(false);
  });
});

it("caches current conditions for 15 minutes and restricts requests to weather services", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    expect(new URL(String(input)).origin).toBe("https://api.open-meteo.com");
    return new Response(JSON.stringify(current(63)));
  });
  const signal = new AbortController().signal;
  expect((await readSailWeather(place, signal, request)).kind).toBe("rain");
  await readSailWeather(place, signal, request);
  expect(request).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(15 * 60_000 + 1);
  await readSailWeather(place, signal, request);
  expect(request).toHaveBeenCalledTimes(2);
});

it("uses official warnings only for a selected US city", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(
    async (input) =>
      new Response(
        JSON.stringify(
          new URL(String(input)).hostname === "api.weather.gov"
            ? {
                features: [
                  {
                    properties: {
                      event: "Tornado Warning",
                      status: "Actual",
                      onset: "2026-12-10T09:00:00Z",
                      expires: "2026-12-10T11:00:00Z",
                    },
                  },
                ],
              }
            : current(95),
        ),
      ),
  );
  expect(
    (
      await readSailWeather(
        { ...place, name: "Chicago", country: "US" },
        new AbortController().signal,
        request,
      )
    ).kind,
  ).toBe("tornado");
  expect(request).toHaveBeenCalledTimes(2);
});

it("cancels refresh work when its visible sail is released", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(current())));
  vi.stubGlobal("fetch", request);
  const changed = vi.fn();
  const stop = watchSailWeather(place, changed);
  await vi.advanceTimersByTimeAsync(1);
  expect(changed).toHaveBeenCalledWith({ kind: "calm", status: "ready" });
  stop();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("never caches a tornado beyond the official warning expiry", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(
    async (input) =>
      new Response(
        JSON.stringify(
          new URL(String(input)).hostname === "api.weather.gov"
            ? {
                features: [
                  {
                    properties: {
                      event: "Tornado Warning",
                      status: "Actual",
                      onset: "2026-12-10T09:00:00Z",
                      expires: "2026-12-10T10:01:00Z",
                    },
                  },
                ],
              }
            : current(95),
        ),
      ),
  );
  const city = { ...place, country: "US" };
  const signal = new AbortController().signal;
  expect((await readSailWeather(city, signal, request)).kind).toBe("tornado");
  vi.advanceTimersByTime(60_001);
  expect((await readSailWeather(city, signal, request)).kind).toBe("storm");
  expect(request).toHaveBeenCalledTimes(4);
});
