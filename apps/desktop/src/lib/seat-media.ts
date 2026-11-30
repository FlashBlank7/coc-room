import type { AssetDescriptorV1 } from "@coc-room/protocol";
import { verifyManagedAsset } from "./asset-store";

export async function resolveCardPortrait(avatarAssetId?: string): Promise<AssetDescriptorV1 | undefined> {
  if (!avatarAssetId) return undefined;
  const asset = await verifyManagedAsset(avatarAssetId);
  if (!asset.mediaType.startsWith("image/")) throw new Error("角色立绘需要一张图片。");
  return asset;
}
