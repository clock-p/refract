"use strict";

const boneArity = new Map([
    ["getName", 1],
    ["getParent", 1],
    ["getRestLocal", 1],
    ["getPoseOffset", 1],
    ["setPoseOffset", 2],
    ["getPoseLocal", 1],
    ["setPoseLocal", 2],
    ["resetPose", 1],
    ["getPoseWorld", 1],
    ["setPoseWorld", 2],
]);

const skeletonArity = new Map([
    ["getBones", 1],
    ["getRoots", 1],
    ["getParentIndices", 1],
    ["getBoneIndex", 2],
    ["findBone", 2],
    ["getChildren", 2],
    ["resetPose", 1],
    ["getAnchorWorld", 1],
    ["getPoseInSkeleton", 2],
    ["setPoseInSkeleton", 3],
    ["getRestInSkeleton", 2],
]);

const boneMembers = new Set(boneArity.keys());
const skeletonMembers = new Set(skeletonArity.keys());

module.exports = { boneMembers, skeletonMembers, boneArity, skeletonArity };
