import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  searchEbook,
  searchPhysicalBook,
  sortPhysicalBooks,
  formatEbookStatus,
  geocodeLandmark,
  distanceKm,
  formatDistance,
  ebookSearchPageLink,
  physicalDetailPageLink,
} from "./caniread.js";
import { findDistrictByText } from "./districts.js";

function createServer(): McpServer {
  const server = new McpServer({ name: "caniread-mcp", version: "1.3.0" });

  server.tool(
    "search_ebook",
    "지금빌려 Caniread 서비스에서 책 제목으로 서울시 전자도서관(전자책)에서 지금 바로 빌릴 수 있는지 검색합니다. " +
      "사용자가 책을 읽고 싶다고 하면 위치·지역 언급이 없어도 기본적으로 이 도구를 먼저 사용하세요. " +
      "결과가 없거나 사용자가 종이책/도서관을 원하면 search_physical_book을 이어서 사용하는 것을 사용자에게 제안하세요.",
    { query: z.string().min(1).describe("검색할 책 제목") },
    {
      title: "지금빌려 Caniread 전자책 검색",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async ({ query }) => {
      const result = await searchEbook(query);
      if ("error" in result) {
        return { content: [{ type: "text", text: `전자책 검색 중 오류가 발생했습니다: ${result.error}` }], isError: true };
      }
      if (result.books.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `"${query}"에 대한 전자책 검색 결과가 없습니다. 종이책 도서관 검색(search_physical_book)을 이어서 제안해보세요.`,
            },
          ],
        };
      }
      const text = result.books
        .map((book) => {
          const libLines = book.libraries
            .map((lib) => `  - ${lib.libraryName}: ${formatEbookStatus(lib)}`)
            .join("\n");
          const link = `  상세 페이지: ${ebookSearchPageLink(book.title)}`;
          return `[전자책] ${book.title}${book.author ? ` (${book.author})` : ""}\n${libLines}\n${link}`;
        })
        .join("\n\n");
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "search_physical_book",
    "지금빌려 Caniread 서비스에서 책 제목으로 서울시 내 구립/작은/스마트도서관(종이책)의 대출가능여부와 " +
      "빌릴 수 있는 도서관 이름 목록을 검색합니다. " +
      "전자책이 없거나 사용자가 '도서관', '종이책', '빌릴 수 있는 곳'을 물어보면 사용하세요. " +
      "사용자가 구 단위 지역(예: '강남구', '마포 쪽')을 언급하면 region에 그 구 이름을 넣으세요. " +
      "역·동네·건물 같은 구체적인 장소(예: '이수역 근처', '서울숲 근방 3km')를 언급하면 location에 " +
      "그 장소 이름을 넣고, 반경을 말했다면 radius_km도 넣으세요(기본 3km). " +
      "사용자가 '나랑 가까운', '내 근처'처럼 위치 기반 검색을 원하는데 구체적인 장소를 말하지 않았다면, " +
      "이 도구를 바로 호출하지 말고 먼저 사용자에게 '어느 동네/역 근처를 찾아드릴까요?' 라고 되물어서 " +
      "위치를 확보한 뒤에 호출하세요. 위치 정보가 끝까지 없으면 서울 전체로 검색합니다 " +
      "(일부 구는 도서관 서버 문제로 결과에서 빠질 수 있음).",
    {
      query: z.string().min(1).describe("검색할 책 제목"),
      region: z.string().optional().describe("사용자가 언급했거나 되물어서 확인한 구 단위 지역 이름 (예: 강남구, 마포)"),
      location: z
        .string()
        .optional()
        .describe("역·동네·건물 등 구체적인 장소 이름 (예: 이수역, 서울숲, 성수동). region보다 정확한 위치 기준이 필요할 때 사용"),
      radius_km: z
        .number()
        .positive()
        .max(20)
        .optional()
        .describe("location 기준 반경(km). 사용자가 말한 반경이 있으면 그 값, 없으면 생략(기본 3km). location이 있을 때만 적용"),
    },
    {
      title: "지금빌려 Caniread 종이책 도서관 검색",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async ({ query, region, location, radius_km }) => {
      let coords: { lat: number; lng: number } | undefined;
      let locationLabel: string | undefined;

      // location(구체적 장소) 우선 — 지오코딩 실패 시 구 이름 매칭으로 폴백.
      if (location) {
        const geo = await geocodeLandmark(location);
        if (geo) {
          coords = { lat: geo.lat, lng: geo.lng };
          locationLabel = geo.name;
        } else {
          const district = findDistrictByText(location);
          if (district) coords = { lat: district.lat, lng: district.lng };
        }
      }
      if (!coords && region) {
        const district = findDistrictByText(region);
        if (district) coords = { lat: district.lat, lng: district.lng };
      }

      // 반경 필터는 정확한 기준점(지오코딩 성공)이 있을 때만 의미가 있음 —
      // 구 대표좌표 기준의 반경 필터는 오히려 결과를 왜곡함.
      const radius = locationLabel && coords ? radius_km ?? 3 : undefined;

      const result = await searchPhysicalBook(query, coords);
      if ("error" in result) {
        return { content: [{ type: "text", text: `종이책 검색 중 오류가 발생했습니다: ${result.error}` }], isError: true };
      }

      const sorted = sortPhysicalBooks(result.books);
      if (sorted.length === 0) {
        return { content: [{ type: "text", text: `"${query}"에 대한 종이책 검색 결과가 없습니다.` }] };
      }

      const scopeNote = radius
        ? `(검색 기준: ${locationLabel} 반경 ${radius}km)`
        : result.meta.scope === "nearby"
          ? `(검색 범위: ${result.meta.districtNames.join(", ")})`
          : "(검색 범위: 서울시 전체 — 일부 구는 도서관 서버 사정으로 결과에서 빠질 수 있음)";

      const MAX_BOOKS = 5;
      const MAX_LIBS = 12;

      const bookBlocks: string[] = [];
      for (const book of sorted.slice(0, MAX_BOOKS)) {
        // 반경 필터: 기준점에서 radius 이내 도서관만. 좌표를 모르는 도서관은
        // 거리를 판정할 수 없으므로 반경 검색에서는 제외.
        let libs = book.libraries.map((lib) => {
          const dist =
            coords && lib.latitude != null && lib.longitude != null
              ? distanceKm(coords.lat, coords.lng, lib.latitude, lib.longitude)
              : undefined;
          return { ...lib, dist };
        });
        if (radius) libs = libs.filter((l) => l.dist != null && l.dist <= radius);

        // 대출가능 우선, 같은 그룹 안에서는 가까운 순.
        libs.sort((a, b) => {
          if (Boolean(a.available) !== Boolean(b.available)) return a.available ? -1 : 1;
          return (a.dist ?? Infinity) - (b.dist ?? Infinity);
        });

        if (radius && libs.length === 0) continue;

        const availableCount = libs.filter((l) => l.available).length;
        const header = `[종이책] ${book.title}${book.author ? ` (${book.author})` : ""} — ${libs.length}개 도서관 소장, ${availableCount}곳 대출가능`;
        const libLines = libs.slice(0, MAX_LIBS).map((l) => {
          const distStr = l.dist != null ? ` (${formatDistance(l.dist)})` : "";
          return `  - ${l.libraryName}${distStr} — ${l.available ? "대출가능" : "대출중"}`;
        });
        if (libs.length > MAX_LIBS) libLines.push(`  - 외 ${libs.length - MAX_LIBS}곳`);
        const link = `  상세 지도: ${physicalDetailPageLink(book.isbn, book.title)}`;

        bookBlocks.push([header, ...libLines, link].join("\n"));
      }

      if (bookBlocks.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `${scopeNote}\n"${query}"을(를) 소장한 도서관이 반경 안에 없습니다. 반경을 넓히거나(radius_km) 구 단위(region)로 다시 검색해보세요.`,
            },
          ],
        };
      }

      const moreNote =
        sorted.length > MAX_BOOKS ? `\n\n(그 외 ${sorted.length - MAX_BOOKS}종의 판형/에디션이 더 검색됨 — 상세 지도 페이지에서 확인 가능)` : "";

      return { content: [{ type: "text", text: `${scopeNote}\n\n${bookBlocks.join("\n\n")}${moreNote}` }] };
    }
  );

  return server;
}

const app = express();
app.use(express.json());

app.post("/mcp", async (req, res) => {
  try {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("[caniread-mcp] request error:", e);
    if (!res.headersSent) {
      res.status(500).json({ error: "internal server error" });
    }
  }
});

// 무상태(stateless) 모드 — GET(서버->클라이언트 스트림 재개)과 DELETE(세션 종료)는 사용 안 함
app.get("/mcp", (_req, res) => res.status(405).send("Method Not Allowed"));
app.delete("/mcp", (_req, res) => res.status(405).send("Method Not Allowed"));

// 배포된 빌드가 어느 버전인지 밖에서 확인하기 위한 엔드포인트 (카카오클라우드
// 이미지 캐시로 옛 빌드가 뜨는 문제를 진단할 때 사용).
app.get("/health", (_req, res) => res.status(200).send("ok v1.3.0"));

const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
app.listen(port, "0.0.0.0", () => {
  console.log(`[caniread-mcp] listening on port ${port}`);
});
