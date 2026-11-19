export { KvPortDO } from "./do.ts";

export default {
  fetch(): Response {
    return new Response("not found", { status: 404 });
  },
};
