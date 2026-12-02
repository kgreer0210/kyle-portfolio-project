import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const createServerClient = vi.hoisted(() => vi.fn());
vi.mock("@supabase/ssr", () => ({ createServerClient }));

import { config, middleware } from "../../middleware";

describe("middleware on /sms", () => {
  it("runs for /sms and only handles the notice cookie, with no auth lookup", async () => {
    expect(config.matcher).toContain("/sms");
    const response = await middleware(
      new NextRequest("https://www.kygrsolutions.com/sms", {
        headers: { cookie: "sms_form_notice=submitted" },
      }),
    );
    expect(createServerClient).not.toHaveBeenCalled();
    expect(response.headers.get("x-middleware-request-x-sms-form-notice")).toBe("submitted");
    expect(response.headers.get("set-cookie")).toMatch(/^sms_form_notice=; Path=\/sms; Max-Age=0;/);
  });
});
