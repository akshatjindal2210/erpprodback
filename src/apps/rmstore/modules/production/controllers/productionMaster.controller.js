import { findProductions, findProduction } from "../models/productionMaster.model.js";
import { enrichProductionMasterRows } from "../utils/erpItems.js";
import { extractListParams, sanitizeFilters } from "../../../../core/lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../../core/lib/utils/helper/helper.js";

const FILTER_FIELDS = ["item_dcode", "approved", "from_date", "to_date"];

export const getProductions = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body || {}, {
      sortBy: "item_dcode",
      order: "DESC",
    });
    const listFilters = sanitizeFilters(filters, FILTER_FIELDS);
    delete listFilters.from_date;
    delete listFilters.to_date;
    const resData = await findProductions({
      filters: listFilters,
      search: sanitizeSearch(search),
      sort: { by: sortBy, order },
      page,
      limit,
    });
    const data = await enrichProductionMasterRows(resData.data || []);
    return res.json({ success: true, ...resData, data });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

export const getProductionById = async (req, res) => {
  try {
    const item_dcode = req.body.item_dcode || req.body.id;
    const row = await findProduction({ item_dcode });
    if (!row) return res.status(404).json({ success: false, message: "Production mapping not found." });
    const [data] = await enrichProductionMasterRows([row]);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
