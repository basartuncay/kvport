import "./jobs/mod.ts";
import { helper } from "./util.ts";
Deno.serve(() => new Response(helper()));
