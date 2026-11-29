import type { APIRoute } from "astro";

import probesSchema from "../../../../cli/schemas/probes.schema.json";

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(probesSchema, null, 2)}\n`, {
    headers: {
      "Content-Type": "application/schema+json; charset=utf-8"
    }
  });
