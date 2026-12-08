import {expect,it} from "vitest";
import {listingsToCsv,listingsToJson} from "@/lib/export";
import type {ItemGroup} from "@/lib/types";

it("exports the same reviewed Size shown on the card without mutating a legacy saved listing",()=>{
  const group:ItemGroup={id:"shirt",sku:"SHIRT-1",name:"Shirt",photoIds:[],status:"done",
    listing:{title:"Shirt",description:"Shirt description",size:"M",item_specifics:{Size:"L"}}};
  const [header,row]=listingsToCsv([group]).split("\r\n").map(line=>line.split(","));
  expect(row[header.indexOf('"Size"')]).toBe('"L"');
  const exported=JSON.parse(listingsToJson([group]));
  expect(exported[0]).toMatchObject({size:"L",item_specifics:{Size:"L"}});
  expect(group.listing!.size).toBe("M");
});
