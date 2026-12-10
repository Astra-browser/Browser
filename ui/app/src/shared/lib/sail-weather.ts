export type SailWeather = "calm" | "wind" | "rain" | "snow" | "storm" | "tornado";
export type WeatherPlace = { name: string; latitude: number; longitude: number; country: string };
export type WeatherState = { kind: SailWeather; status: "ready" | "unavailable" };
const FRESH_MS = 15 * 60_000;
let cached: { key: string; value: WeatherState; expires: number } | undefined;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}
export function weatherPlace(value: unknown): WeatherPlace | null {
  const p = record(value);
  return p &&
    typeof p.name === "string" &&
    p.name.length > 0 &&
    p.name.length <= 200 &&
    finite(p.latitude, -90, 90) &&
    finite(p.longitude, -180, 180) &&
    typeof p.country === "string" &&
    /^[A-Z]{2}$/.test(p.country)
    ? { name: p.name, latitude: p.latitude, longitude: p.longitude, country: p.country }
    : null;
}
export function decodeWeatherPlace(value: string): WeatherPlace | null {
  try {
    return weatherPlace(JSON.parse(value));
  } catch {
    return null;
  }
}
async function json(url: URL, signal: AbortSignal, request: typeof fetch): Promise<unknown> {
  const response = await request(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    headers: {
      Accept: url.hostname === "api.weather.gov" ? "application/geo+json" : "application/json",
    },
  });
  if (!response.ok) throw new Error("Weather service unavailable");
  const text = await response.text();
  if (text.length > 512_000) throw new Error("Weather response too large");
  return JSON.parse(text) as unknown;
}
export async function findWeatherCities(
  query: string,
  signal: AbortSignal,
): Promise<WeatherPlace[]> {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.search = new URLSearchParams({
    name: query.trim().slice(0, 100),
    count: "5",
    language: "en",
    format: "json",
  }).toString();
  const data = record(await json(url, signal, fetch));
  if (!Array.isArray(data?.results)) return [];
  return data.results.slice(0, 5).flatMap((value: unknown) => {
    const row = record(value);
    if (!row) return [];
    const name = [row.name, row.admin1, row.country]
      .filter((v) => typeof v === "string" && v.length > 0)
      .join(", ");
    const place = weatherPlace({
      name,
      latitude: row.latitude,
      longitude: row.longitude,
      country: row.country_code,
    });
    return place ? [place] : [];
  });
}
export function forecastWeather(value: unknown): SailWeather {
  const current = record(record(value)?.current);
  if (
    !current ||
    !finite(current.weather_code, 0, 99) ||
    !finite(current.wind_speed_10m, 0, 500) ||
    !finite(current.wind_gusts_10m, 0, 600)
  )
    throw new Error("Invalid current weather");
  const time = current.time;
  const observed =
    typeof time === "string" ? Date.parse(time.endsWith("Z") ? time : time + "Z") : NaN;
  if (!Number.isFinite(observed) || Math.abs(Date.now() - observed) > 3 * 60 * 60_000)
    throw new Error("Stale current weather");
  const code = current.weather_code;
  if (
    ![
      0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85,
      86, 95, 96, 99,
    ].includes(code)
  )
    throw new Error("Unknown weather code");
  if ([95, 96, 99].includes(code)) return "storm";
  if ((code >= 71 && code <= 77) || [85, 86].includes(code)) return "snow";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  return current.wind_speed_10m >= 25 || current.wind_gusts_10m >= 40 ? "wind" : "calm";
}
function tornadoWarningUntil(value: unknown, now = Date.now()): number | null {
  const data = record(value);
  if (!Array.isArray(data?.features)) return null;
  let until = 0;
  for (const feature of data.features) {
    const p = record(record(feature)?.properties);
    if (
      !p ||
      p.event !== "Tornado Warning" ||
      p.status !== "Actual" ||
      p.messageType === "Cancel" ||
      typeof p.expires !== "string"
    )
      continue;
    const expires = Date.parse(p.expires);
    const starts =
      typeof p.onset === "string"
        ? Date.parse(p.onset)
        : typeof p.effective === "string"
          ? Date.parse(p.effective)
          : NaN;
    const ends = typeof p.ends === "string" ? Date.parse(p.ends) : expires;
    if (
      Number.isFinite(starts) &&
      starts <= now &&
      Number.isFinite(expires) &&
      expires > now &&
      ends > now
    ) {
      until = Math.max(until, Math.min(expires, ends));
    }
  }
  return until || null;
}
export function tornadoWarning(value: unknown, now = Date.now()): boolean {
  return tornadoWarningUntil(value, now) !== null;
}
export async function readSailWeather(
  place: WeatherPlace,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<WeatherState> {
  const key = JSON.stringify(place);
  if (cached?.key === key && cached.expires > Date.now()) return cached.value;
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "weather_code,wind_speed_10m,wind_gusts_10m",
    wind_speed_unit: "kmh",
  }).toString();
  let kind = forecastWeather(await json(url, signal, request));
  let expires = Date.now() + FRESH_MS;
  if (place.country === "US") {
    try {
      const alerts = new URL("https://api.weather.gov/alerts/active");
      alerts.search = new URLSearchParams({
        point: `${place.latitude},${place.longitude}`,
        event: "Tornado Warning",
      }).toString();
      const warningEnds = tornadoWarningUntil(await json(alerts, signal, request));
      if (warningEnds !== null) {
        kind = "tornado";
        expires = Math.min(expires, warningEnds);
      }
    } catch {
      if (signal.aborted) throw signal.reason;
    }
  }
  if (signal.aborted) throw signal.reason;
  const value: WeatherState = { kind, status: "ready" };
  cached = { key, value, expires };
  return value;
}
export function clearSailWeatherCache() {
  cached = undefined;
}

export function watchSailWeather(
  place: WeatherPlace,
  changed: (weather: WeatherState) => void,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    try {
      const weather = await readSailWeather(place, controller.signal);
      if (!controller.signal.aborted) changed(weather);
    } catch {
      if (!controller.signal.aborted) {
        const value: WeatherState = { kind: "calm", status: "unavailable" };
        cached = { key: JSON.stringify(place), value, expires: Date.now() + 3 * 60_000 };
        changed(value);
      }
    }
    if (!controller.signal.aborted)
      timer = setTimeout(
        () => {
          void refresh();
        },
        Math.max(1000, (cached?.expires ?? Date.now() + FRESH_MS) - Date.now()),
      );
  }
  void refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
