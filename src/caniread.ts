// caniread.vercel.app의 기존 검색 API를 그대로 호출하는 얇은 클라이언트.
// 스크레이핑/그룹화 로직을 여기서 복제하지 않고 bookmap 프로덕션 API에 위임한다 —
// 로직이 바뀌어도 이 MCP 서버는 손댈 필요 없게.
const BASE_URL = "https://caniread.vercel.app";

export type EbookLibraryEntry = {
  libraryName: string;
  available: boolean;
  loanableCount?: number;
  loanInfo?: string;
  url?: string;
};

export type EbookBook = {
  title: string;
  author?: string;
  publisher?: string;
  libraries: EbookLibraryEntry[];
};

export async function searchEbook(query: string): Promise<{ books: EbookBook[] } | { error: string }> {
  const url = `${BASE_URL}/api/ebook-search?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(40000) });
  const json = (await res.json()) as
    | { success: true; data: { books: EbookBook[]; total: number } }
    | { success: false; error: string };
  if (!json.success) return { error: json.error };
  return { books: json.data.books };
}

export type PhysicalLibraryEntry = {
  libraryName: string;
  available?: boolean;
  latitude?: number;
  longitude?: number;
};

export type PhysicalBook = {
  isbn: string;
  title: string;
  author?: string;
  publisher?: string;
  publishYear?: number;
  libraries: PhysicalLibraryEntry[];
};

export type PhysicalSearchResult = {
  books: PhysicalBook[];
  meta: { scope: "nearby" | "all"; districtNames: string[] };
};

export async function searchPhysicalBook(
  query: string,
  coords?: { lat: number; lng: number }
): Promise<PhysicalSearchResult | { error: string }> {
  const url = new URL(`${BASE_URL}/api/physical-search`);
  url.searchParams.set("q", query);
  if (coords) {
    url.searchParams.set("lat", String(coords.lat));
    url.searchParams.set("lng", String(coords.lng));
  }

  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(45000) });
  if (!res.body) return { error: "스트림 응답이 없습니다." };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let finalData: PhysicalSearchResult | null = null;
  let errorMsg: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const data = JSON.parse(line);
      if (data.type === "done") {
        if (data.success) finalData = data.data;
        else errorMsg = data.error ?? "검색 중 오류가 발생했습니다.";
      }
    }
  }

  if (errorMsg) return { error: errorMsg };
  if (!finalData) return { error: "응답을 받지 못했습니다." };
  return finalData;
}

export function sortPhysicalBooks(books: PhysicalBook[]): PhysicalBook[] {
  return [...books].sort((a, b) => {
    const diff = b.libraries.length - a.libraries.length;
    if (diff !== 0) return diff;
    const aAvail = a.libraries.filter((l) => l.available).length;
    const bAvail = b.libraries.filter((l) => l.available).length;
    return bAvail - aAvail;
  });
}

// 카카오맵 API 키 없이도 열리는 길찾기 딥링크 (도착지만 지정하는 형식).
export function kakaoMapDirectionsLink(name: string, lat: number, lng: number): string {
  return `https://map.kakao.com/link/to/${encodeURIComponent(name)},${lat},${lng}`;
}

export function formatEbookStatus(lib: EbookLibraryEntry): string {
  if (typeof lib.loanableCount === "number") {
    return lib.loanableCount > 0 ? `${lib.loanableCount}권 대출가능` : "모두 대출중";
  }
  if (lib.loanInfo?.includes("사이트 확인")) return lib.loanInfo;
  return lib.available ? "대출가능" : "대출중";
}
