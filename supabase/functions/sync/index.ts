import { handle } from "../_shared/serve.ts";
import { sync } from "./sync.ts";

export default { fetch: handle(sync) };
