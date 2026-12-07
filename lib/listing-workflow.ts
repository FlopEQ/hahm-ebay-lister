import { buildSku } from "./sku";
import type { ItemGroup, ListingResult, StagedOffer } from "./types";

/** Allocate a new SKU without reusing one still present after a group deletion. */
export function nextGroupSku(groups: Pick<ItemGroup,"sku">[], prefix: string, skuStart = 0): string {
  const used=new Set(groups.map(group=>group.sku.trim().toLowerCase()));
  let index=(Number.isSafeInteger(skuStart) && skuStart >= 0 ? skuStart : 0)+groups.length;
  while (used.has(buildSku(prefix,index).toLowerCase())) index++;
  return buildSku(prefix,index);
}

export const GENERIC_CONDITIONS = [
  {value:"NEW_WITH_TAGS",label:"New with tags"}, {value:"NEW_NO_TAGS",label:"New without tags"},
  {value:"EXCELLENT",label:"Excellent"}, {value:"VERY_GOOD",label:"Very good"},
  {value:"GOOD",label:"Good"}, {value:"FAIR",label:"Fair"},
];
export function listingConditionControl(group: ItemGroup) {
  return {value:group.ebayPreparation ? group.listing?.ebay_condition || "" : group.listing?.condition || "",
    options:group.ebayPreparation?.conditions || GENERIC_CONDITIONS};
}
export function listingConditionPatch(group: ItemGroup, value:string): Partial<ListingResult> {
  return group.ebayPreparation ? {ebay_condition:value} : {condition:value};
}

export type StagedAction = "publish" | "delete";
export function isCurrentStagedOffer(groups:ItemGroup[], offer:StagedOffer): boolean {
  return groups.some(group=>group.offerId === offer.offerId && group.sku === offer.sku && group.postStatus !== "posted");
}
export interface ConfirmedStagedResult { success?:boolean;sku?:string;offerId?:string;listingId?:string }
export function confirmStagedResult(action:StagedAction, offer:StagedOffer, result:ConfirmedStagedResult): void {
  if (result.success !== true || result.offerId !== offer.offerId || result.sku !== offer.sku ||
      (action === "publish" && (typeof result.listingId !== "string" || !result.listingId.trim())))
    throw new Error("eBay did not confirm this offer's result. Reload staged offers before trying again.");
}
/** Match the exact staged offer as well as SKU; never adopt another account's or newer offer. */
export function applyConfirmedStagedResult(groups:ItemGroup[],action:StagedAction,offer:StagedOffer,result:ConfirmedStagedResult): ItemGroup[] {
  confirmStagedResult(action,offer,result);
  return groups.map(group=>{
    if (group.offerId !== offer.offerId || group.sku !== offer.sku) return group;
    if (action === "publish") return {...group,postStatus:"posted",listingId:result.listingId,postError:undefined};
    // A stale delete result must never undo a locally confirmed publication.
    if (group.postStatus === "posted") return group;
    return {...group,postStatus:"idle",offerId:undefined,listingId:undefined,ebayAttempt:undefined,
      postError:undefined,postWarnings:[...(group.postWarnings || []),"The staged offer was deleted. Review this item before staging it again."]};
  });
}
