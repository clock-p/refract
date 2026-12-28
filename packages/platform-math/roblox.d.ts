import "./vec3";

declare module "./vec3" {
    interface Vec3Host { readonly vector: Vector3; }
}

import "./cframe";
type EnginePose = CFrame;
declare module "./cframe" {
    interface CFrameHost { readonly pose: EnginePose; }
}

import "./vec2";
declare module "./vec2" {
    interface Vec2Host { readonly vector: Vector2; }
}

import "./color3";
type EngineColor3 = Color3;
declare module "./color3" {
    interface Color3Host { readonly color: EngineColor3; }
}

import "./rng-host";
type EngineRandom = Random;
declare module "./rng-host" {
    interface RngHost { readonly random: EngineRandom; }
}
