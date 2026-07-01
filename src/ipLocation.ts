// 챗봇 요청에 GPS가 없을 때, "나랑 가까운" 트리거 시 시도해보는 최후 수단.
// 카카오 플랫폼을 거쳐오는 요청이라 실제 사용자 IP가 아니라 카카오 서버 IP가
// 잡힐 가능성이 높음 — 정확도를 보장하지 않는 best-effort 폴백.
export type LatLng = { lat: number; lng: number };

const PRIVATE_IP_PREFIXES = ["10.", "127.", "192.168.", "::1"];

export async function geolocateIp(ip: string | undefined): Promise<LatLng | null> {
  if (!ip) return null;
  if (PRIVATE_IP_PREFIXES.some((p) => ip.startsWith(p))) return null;

  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      success: boolean;
      latitude?: number;
      longitude?: number;
      country_code?: string;
    };
    if (!json.success || json.latitude === undefined || json.longitude === undefined) return null;
    // 대한민국 밖으로 나오면(카카오 서버/CDN IP일 가능성 높음) 신뢰하지 않음
    if (json.country_code && json.country_code !== "KR") return null;
    return { lat: json.latitude, lng: json.longitude };
  } catch {
    return null;
  }
}

export function extractClientIp(headers: Record<string, string | string[] | undefined>, fallback: string | undefined): string | undefined {
  const forwarded = headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].trim();
  }
  return fallback;
}
