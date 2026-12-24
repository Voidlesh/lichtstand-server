import { handle } from "../_shared/serve.ts";
import { mcp } from "./mcp.ts";

export default { fetch: handle(mcp) };
