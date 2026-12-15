import { describe, it, expect, vi, afterEach } from "vitest";
import { prepareDocumentInput, isTextDocument } from "../src/services/media.js";
import { sendTelegramDocument } from "../src/services/telegram.js";
import { executeTool } from "../src/tools/executor.js";
import { validateToolArgs } from "../src/agent/registry.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Telegram document I/O", () => {
  it("isTextDocument mengenali teks/kode/CSV/JSON/Markdown dan menolak biner", () => {
    expect(isTextDocument("data.csv", "text/csv")).toBe(true);
    expect(isTextDocument("handler.ts", "")).toBe(true);
    expect(isTextDocument("app.exe", "application/octet-stream")).toBe(false);
    expect(isTextDocument("report.pdf", "application/pdf")).toBe(false);
  });

  it("prepareDocumentInput mengunduh file teks, memotong yang > 30000 karakter, memproses PDF, dan menolak biner/oversized", async () => {
    const oversized = await prepareDocumentInput("tok", {
      file_id: "f1",
      file_name: "big.txt",
      mime_type: "text/plain",
      file_size: 700 * 1024,
    });
    expect(oversized.kind).toBe("unsupported");
    expect(oversized.reason).toContain("512 KB");

    const binary = await prepareDocumentInput("tok", {
      file_id: "f2",
      file_name: "archive.zip",
      mime_type: "application/zip",
      file_size: 1000,
    });
    expect(binary.kind).toBe("unsupported");

    const bigText = "A".repeat(31000);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "docs/note.md", file_size: bigText.length } }));
      }
      return new Response(bigText, { status: 200 });
    }));

    const txtRes = await prepareDocumentInput("tok", {
      file_id: "f3",
      file_name: "note.md",
      mime_type: "text/markdown",
      file_size: bigText.length,
    });
    expect(txtRes.kind).toBe("text");
    expect(txtRes.truncated).toBe(true);
    expect(txtRes.textContent).toContain("... [dipotong, total 31000 karakter]");

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "docs/spec.pdf", file_size: pdfBytes.length } }));
      }
      return new Response(pdfBytes, { status: 200 });
    }));

    const pdfRes = await prepareDocumentInput("tok", {
      file_id: "f4",
      file_name: "spec.pdf",
      mime_type: "application/pdf",
      file_size: pdfBytes.length,
    });
    expect(pdfRes.kind).toBe("media");
    expect(pdfRes.mediaPart.inline_data.mime_type).toBe("application/pdf");
    expect(pdfRes.mediaPart.inline_data.data).toBe("JVBERg==");
  });

  it("sendTelegramDocument menyaring nama file dan executeTool('sendDocument') mengirim via Telegram", async () => {
    expect(validateToolArgs("sendDocument", { filename: "out.csv", content: "a,b\n1,2" }).valid).toBe(true);

    const fetchMock = vi.fn(async (_url, init) => {
      const form = init.body;
      expect(form).toBeInstanceOf(FormData);
      expect(form.get("chat_id")).toBe("99");
      expect(form.get("document").name).toBe("hasil.csv");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const direct = await sendTelegramDocument("tok", "99", "../../secret/hasil.csv", "col1,col2\n1,2", "<b>ok</b>");
    expect(direct.message_id).toBe(77);

    const viaTool = await executeTool(
      "sendDocument",
      { filename: "dir/hasil.csv", content: "col1\nx", caption: "laporan" },
      { TELEGRAM_BOT_TOKEN: "tok" },
      "99"
    );
    expect(viaTool.message_id).toBe(77);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
