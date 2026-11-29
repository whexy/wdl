import PAGE from "../ui/index.html";
import { handlePanelRequest } from "./panel.js";

export default {
  /** @param {Request} request @param {import("./panel.js").PanelEnv} env */
  fetch(request, env) {
    return handlePanelRequest(request, env, PAGE);
  },
};
