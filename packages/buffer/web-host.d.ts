import "./index";
declare module "./index" {
    interface BufferHost {
        readonly storage: DataView;
    }
}
