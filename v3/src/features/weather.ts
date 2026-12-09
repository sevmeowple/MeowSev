// 天气：Open-Meteo（免费、无需 key），天气码映射沿用 v2 的 config/AI/plugins/weather.ts

export const WEATHER_CODE_MAP: Record<number, string> = {
  0: "晴朗", 1: "主要晴朗", 2: "部分多云", 3: "阴天",
  45: "雾", 48: "结霜雾",
  51: "小毛毛雨", 53: "中毛毛雨", 55: "大毛毛雨",
  56: "轻结冰毛毛雨", 57: "重结冰毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨",
  66: "轻结冰雨", 67: "重结冰雨",
  71: "小雪", 73: "中雪", 75: "大雪",
  77: "雪粒", 80: "小阵雨", 81: "中阵雨", 82: "暴雨",
  85: "小阵雪", 86: "大阵雪",
  95: "雷暴", 96: "雷暴伴小冰雹", 99: "雷暴伴大冰雹",
};

export const WEATHER_ICONS: Record<number, string> = {
  0: "☀️", 1: "🌤️", 2: "⛅", 3: "☁️",
  45: "🌫️", 48: "🌫️",
  51: "🌦️", 53: "🌦️", 55: "🌧️", 56: "🌧️", 57: "🌧️",
  61: "🌧️", 63: "🌧️", 65: "⛈️", 66: "🌧️", 67: "🌧️",
  71: "🌨️", 73: "❄️", 75: "❄️", 77: "🌨️",
  80: "🌦️", 81: "🌧️", 82: "⛈️", 85: "🌨️", 86: "❄️",
  95: "⛈️", 96: "⛈️", 99: "⛈️",
};

export interface GeoResult {
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
  population?: number;
}

export interface WeatherReport {
  place: GeoResult;
  current: { temperature: number; apparent: number; humidity: number; wind: number; code: number; time: string };
  daily: { date: string; max: number; min: number; code: number; precipProb: number }[];
}

type Fetch = typeof fetch;

export async function geocode(query: string, fetchImpl: Fetch = fetch): Promise<GeoResult | null> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=5&language=zh&format=json`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`地理编码失败 HTTP ${res.status}`);
  const data = (await res.json()) as { results?: (GeoResult & { population?: number })[] };
  const results = data.results ?? [];
  if (!results.length) return null;
  // 同名地点（如「东京」）优先人口最多的那个
  return results.reduce((best, r) => ((r.population ?? 0) > (best.population ?? 0) ? r : best), results[0]);
}

export async function getWeather(query: string, fetchImpl: Fetch = fetch): Promise<WeatherReport | null> {
  // 「合肥市」「蜀山区」这类后缀会让地理编码匹配不上，先原样查，查不到再去掉后缀
  let place = await geocode(query, fetchImpl);
  const stripped = query.replace(/[市区县省]$/, "");
  if (!place && stripped !== query && stripped) place = await geocode(stripped, fetchImpl);
  if (!place) return null;
  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    timezone: "auto",
    forecast_days: "3",
  });
  const res = await fetchImpl(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`天气查询失败 HTTP ${res.status}`);
  const d = (await res.json()) as any;
  return {
    place,
    current: {
      temperature: d.current.temperature_2m,
      apparent: d.current.apparent_temperature,
      humidity: d.current.relative_humidity_2m,
      wind: d.current.wind_speed_10m,
      code: d.current.weather_code,
      time: d.current.time,
    },
    daily: (d.daily.time as string[]).map((date, i) => ({
      date,
      max: d.daily.temperature_2m_max[i],
      min: d.daily.temperature_2m_min[i],
      code: d.daily.weather_code[i],
      precipProb: d.daily.precipitation_probability_max?.[i] ?? 0,
    })),
  };
}

export function formatWeather(r: WeatherReport): string {
  const c = r.current;
  const where = [r.place.name, r.place.admin1, r.place.country].filter(Boolean).join("，");
  const label = (code: number) => `${WEATHER_ICONS[code] ?? ""}${WEATHER_CODE_MAP[code] ?? `天气码${code}`}`;
  const lines = [
    `📍 ${where}`,
    `现在 ${label(c.code)} ${Math.round(c.temperature)}°C（体感 ${Math.round(c.apparent)}°C）`,
    `湿度 ${c.humidity}% · 风速 ${c.wind} km/h`,
  ];
  const names = ["今天", "明天", "后天"];
  r.daily.forEach((d, i) => {
    lines.push(`${names[i] ?? d.date} ${label(d.code)} ${Math.round(d.min)}~${Math.round(d.max)}°C 降水概率 ${d.precipProb}%`);
  });
  return lines.join("\n");
}
