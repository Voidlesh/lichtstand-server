import { handle } from "../_shared/serve.ts";
import { account } from "./account.ts";

export default { fetch: handle(account) };
