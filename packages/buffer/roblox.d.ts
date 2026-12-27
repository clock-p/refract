import "./index";
declare module "./index" {
    interface BufferHost {
        readonly storage: buffer;
        readonly vector: Vector3;
    }
}
