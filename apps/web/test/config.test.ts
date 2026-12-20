import { describe, expect, it } from "vitest";
import { DEFAULT_SCOPES, parseFolderId, readConfig, rpIdFor } from "../src/config.js";

describe("web config", () => {
  it("pins the WebAuthn rpId to strandbox.app in production and localhost in development, nothing else", () => {
    expect(rpIdFor("strandbox.app")).toBe("strandbox.app");
    expect(rpIdFor("www.strandbox.app")).toBe("strandbox.app");
    expect(rpIdFor("localhost")).toBe("localhost");
    for (const h of ["strandbox.pages.dev", "strandbox.workers.dev", "127.0.0.1", "evilstrandbox.app", "strandbox.app.evil.com"])
      expect(() => rpIdFor(h)).toThrow(/only work on strandbox.app or localhost/);
  });
  it("asks for drive.file and drive.appdata by default, never the restricted drive scope (proposal 0008)", () => {
    expect(DEFAULT_SCOPES).toEqual(["https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/drive.appdata"]);
    expect(DEFAULT_SCOPES).not.toContain("https://www.googleapis.com/auth/drive");
  });
  it("reads the Google config with the default scopes, overridable", () => {
    const c = readConfig({ VITE_GOOGLE_CLIENT_ID: "cid", VITE_GOOGLE_APP_ID: "83519627408" });
    expect(c).toEqual({
      clientId: "cid",
      apiKey: "",
      appId: "83519627408",
      scopes: DEFAULT_SCOPES,
      authMode: "auto",
      popupRedirectUri: "postmessage",
    });
    expect(readConfig({ VITE_GOOGLE_AUTH_MODE: "token" }).authMode).toBe("token");
    expect(readConfig({ VITE_GOOGLE_AUTH_MODE: "nonsense" }).authMode).toBe("auto");
    expect(readConfig({ VITE_GOOGLE_SCOPES: " a  b " }).scopes).toEqual(["a", "b"]);
  });
  it("parses Drive folder links and ids", () => {
    const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    expect(parseFolderId(`https://drive.google.com/drive/folders/${id}?usp=sharing`)).toBe(id);
    expect(parseFolderId(`https://drive.google.com/drive/u/1/folders/${id}`)).toBe(id);
    expect(parseFolderId(`https://drive.google.com/open?id=${id}`)).toBe(id);
    expect(parseFolderId(` ${id} `)).toBe(id);
    expect(parseFolderId("not a link")).toBeNull();
  });
});
