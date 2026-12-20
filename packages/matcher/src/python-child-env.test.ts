import { describe, expect, it } from "vitest";
import { pythonChildEnv } from "./opencv-zoo.js";

describe("pythonChildEnv", () => {
  it("drops variables that carry secrets and keeps the ones Python needs", () => {
    const env = pythonChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/eidetic",
      PYTHONPATH: "/opt/py",
      DATABASE_URL: "postgres://u:p@h/db",
      PGPASSWORD: "p",
      PGPASSFILE: "/x",
      OPENBAO_TOKEN: "t",
      EIDETIC_SEALING_KEY: "k",
      AUDIT_SIGNING_KEY: "k",
      SIGNING_KEY_ID: "id",
      API_KEY: "k",
      OPENAI_APIKEY: "k",
      DB_PASSWORD: "p",
      AWS_CREDENTIALS: "c",
      TLS_PRIVATE_PEM: "p",
      Bearer_Header: "b",
      client_secret: "s",
    });
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "PYTHONPATH"]);
  });

  it("keeps variables that only look similar, and does not mutate its input", () => {
    const input: NodeJS.ProcessEnv = { KEYBOARD_LAYOUT: "us", MONKEY: "1", PGHOST: "h" };
    const copy = { ...input };
    expect(pythonChildEnv(input)).toEqual({ KEYBOARD_LAYOUT: "us", MONKEY: "1", PGHOST: "h" });
    expect(input).toEqual(copy);
  });
});
