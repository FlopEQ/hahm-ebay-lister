import { describe, expect, it, vi } from "vitest";
import { recoverPhotoUploads, type PhotoUploadReceipt, type SavedPhotoUploadReceipts } from "@/lib/uploadBatches";
const photo = (index:number) => ({mediaType:"image/jpeg",data:`photo-${index}`});
const url = (index:number) => `https://i.ebayimg.com/photo-${index}.jpg`;
const receipt = (index:number) => ({index,url:url(index)});

// Exercise the same orchestration used by the page; the transport never posts to eBay.
describe("resuming a listing's photo upload attempt", () => {
  it.each([0,1])("persists every success when photo %i fails, retries only that gap, and preserves cover order", async failedIndex => {
    const images = Array.from({length:4},(_,index) => photo(index));
    let saved: SavedPhotoUploadReceipts | undefined;
    const persist = vi.fn(async (receipts:PhotoUploadReceipt[]) => { saved = {receipts}; });
    const publish = vi.fn();
    const transport = vi.fn().mockResolvedValueOnce({ok:false,error:"Photo rejected",receipts:
      [3,0,2,1].filter(index => index !== failedIndex).map(receipt)});
    await expect(recoverPhotoUploads(images,saved,transport,persist).then(publish)).rejects.toThrow("Photo rejected");
    expect(publish).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(saved!.receipts).toEqual([0,1,2,3].filter(index => index !== failedIndex).map(receipt));
    transport.mockResolvedValueOnce({ok:true,receipts:[receipt(failedIndex)]});
    await recoverPhotoUploads(images,saved,transport,persist).then(publish);
    expect(transport).toHaveBeenLastCalledWith([photo(failedIndex)],[failedIndex]);
    expect(publish).toHaveBeenCalledExactlyOnceWith([url(0),url(1),url(2),url(3)]);
    expect(saved!.receipts).toEqual([0,1,2,3].map(receipt));
  });
  it("migrates a legacy prefix without reuploading it and keeps complete legacy receipts usable", async () => {
    const images = Array.from({length:4},(_,index) => photo(index));
    const transport = vi.fn().mockResolvedValue({ok:true,receipts:[receipt(3),receipt(2)]});
    const persist = vi.fn(async () => {});
    expect(await recoverPhotoUploads(images,{urls:[url(0),url(1)]},transport,persist)).toEqual([url(0),url(1),url(2),url(3)]);
    expect(transport).toHaveBeenCalledExactlyOnceWith([photo(2),photo(3)],[2,3]);
    expect(persist).toHaveBeenCalledExactlyOnceWith([0,1,2,3].map(receipt));
    transport.mockClear(); persist.mockClear();
    expect(await recoverPhotoUploads(images,{urls:[url(0),url(1),url(2),url(3)]},transport,persist)).toEqual([url(0),url(1),url(2),url(3)]);
    expect(transport).not.toHaveBeenCalled();
  });
  it("keeps prior completed batches when a later response is interrupted, with no automatic retry", async () => {
    const images = Array.from({length:6},(_,index) => photo(index));
    let saved: SavedPhotoUploadReceipts | undefined;
    const persist = async (receipts:PhotoUploadReceipt[]) => { saved = {receipts}; };
    const transport = vi.fn().mockResolvedValueOnce({ok:true,receipts:[0,1,2,3].map(receipt)})
      .mockRejectedValueOnce(new Error("Response lost"));
    await expect(recoverPhotoUploads(images,undefined,transport,persist)).rejects.toThrow("Response lost");
    expect(transport).toHaveBeenCalledTimes(2);
    expect(saved!.receipts).toEqual([0,1,2,3].map(receipt));
    transport.mockResolvedValueOnce({ok:true,receipts:[4,5].map(receipt)});
    expect(await recoverPhotoUploads(images,saved,transport,persist)).toEqual([0,1,2,3,4,5].map(url));
    expect(transport).toHaveBeenLastCalledWith([photo(4),photo(5)],[4,5]);
  });
  it.each([
    null,
    {ok:true},
    {ok:"true",receipts:[receipt(0),receipt(1)]},
    {ok:true,urls:[url(0),url(1)]},
    {ok:true,receipts:[receipt(0)]},
    {ok:true,receipts:[receipt(0),{index:1,url:"https://attacker.example/photo.jpg"}]},
    {ok:true,receipts:[receipt(0),receipt(2)]},
    {ok:true,receipts:[receipt(0),{index:1,url:url(0)}]},
  ])("never publishes after an incomplete or unexpected response %j", async response => {
    const transport = vi.fn().mockResolvedValue(response);
    const publish = vi.fn();
    await expect(recoverPhotoUploads([photo(0),photo(1)],undefined,transport,async () => {}).then(publish)).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("does not mutate saved confirmations after malformed or conflicting data", async () => {
    for (const response of [
      {ok:"true",receipts:[receipt(0)]},
      {ok:true,receipts:[{index:0,url:url(1)}]},
      {ok:true,receipts:[receipt(1),{index:2,url:"https://attacker.example/photo.jpg"}]},
    ]) {
      const saved = {receipts:[receipt(0)]};
      const persist = vi.fn(async () => {});
      await expect(recoverPhotoUploads([photo(0),photo(1),photo(2)],saved,vi.fn().mockResolvedValue(response),persist)).rejects.toThrow();
      expect(persist).not.toHaveBeenCalled();
      expect(saved).toEqual({receipts:[receipt(0)]});
    }
  });
  it("stops before publication when confirmations cannot be saved", async () => {
    const transport = vi.fn().mockResolvedValue({ok:true,receipts:[receipt(0)]});
    const publish = vi.fn();
    await expect(recoverPhotoUploads([photo(0)],undefined,transport,async () => {throw new Error("Batch save conflicted");})
      .then(publish)).rejects.toThrow("Batch save conflicted");
    expect(publish).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
