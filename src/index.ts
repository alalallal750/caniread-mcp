import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  searchEbook,
  searchPhysicalBook,
  sortPhysicalBooks,
  formatEbookStatus,
} from "./caniread.js";
import { findDistrictByText } from "./districts.js";

function createServer(): McpServer {
  const server = new McpServer({ name: "caniread-mcp", version: "1.2.0" });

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
          return `[전자책] ${book.title}${book.author ? ` (${book.author})` : ""}\n${libLines}`;
        })
        .join("\n\n");
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "search_physical_book",
    "지금빌려 Caniread 서비스에서 책 제목으로 서울시 내 구립/작은/스마트도서관(종이책)의 대출가능여부를 검색합니다. " +
      "전자책이 없거나 사용자가 '도서관', '종이책', '빌릴 수 있는 곳'을 물어보면 사용하세요. " +
      "사용자가 특정 지역(예: '강남구', '마포 쪽')을 언급하면 region에 그 구 이름을 넣으세요. " +
      "사용자가 '나랑 가까운', '내 근처'처럼 위치 기반 검색을 원하는데 구체적인 지역을 말하지 않았다면, " +
      "이 도구를 바로 호출하지 말고 먼저 사용자에게 '어느 동네/구 근처를 찾아드릴까요?' 라고 되물어서 " +
      "region을 확보한 뒤에 호출하세요. region이 끝까지 없으면 서울 전체로 검색합니다 " +
      "(일부 구는 도서관 서버 문제로 결과에서 빠질 수 있음).",
    {
      query: z.string().min(1).describe("검색할 책 제목"),
      region: z.string().optional().describe("사용자가 언급했거나 되물어서 확인한 지역/구 이름 (예: 강남구, 마포)"),
    },
    {
      title: "지금빌려 Caniread 종이책 도서관 검색",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async ({ query, region }) => {
      let coords: { lat: number; lng: number } | undefined;

      if (region) {
        const district = findDistrictByText(region);
        if (district) coords = { lat: district.lat, lng: district.lng };
      }

      const result = await searchPhysicalBook(query, coords);
      if ("error" in result) {
        return { content: [{ type: "text", text: `종이책 검색 중 오류가 발생했습니다: ${result.error}` }], isError: true };
      }

      const sorted = sortPhysicalBooks(result.books);
      if (sorted.length === 0) {
        return { content: [{ type: "text", text: `"${query}"에 대한 종이책 검색 결과가 없습니다.` }] };
      }

      const scopeNote =
        result.meta.scope === "nearby"
          ? `(검색 범위: ${result.meta.districtNames.join(", ")})`
          : "(검색 범위: 서울시 전체 — 일부 구는 도서관 서버 사정으로 결과에서 빠질 수 있음)";

      const lines = sorted.slice(0, 10).map((book) => {
        const availableCount = book.libraries.filter((l) => l.available).length;
        return `[종이책] ${book.title}${book.author ? ` (${book.author})` : ""} — ${book.libraries.length}개 도서관 소장, ${availableCount}곳 대출가능`;
      });

      return { content: [{ type: "text", text: `${scopeNote}\n\n${lines.join("\n")}` }] };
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
app.get("/health", (_req, res) => res.status(200).send("ok v1.2.0"));

const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
app.listen(port, "0.0.0.0", () => {
  console.log(`[caniread-mcp] listening on port ${port}`);
});
