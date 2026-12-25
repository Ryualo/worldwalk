import { Appearance, BoundingSphere, Cartesian3, ComponentDatatype, CullFace, Ellipsoid, EllipsoidGeometry, GeometryInstance, Material, Primitive, VertexFormat } from 'cesium';

/**
 * The thin band of light around the Earth. Cesium's own atmosphere marches rays through 65,000
 * vertices on every frame, two thirds of the drawing time without a fast GPU. This is one small
 * shell and one exponential: brightness falls off with the height at which a line of sight passes the ground.
 */
export function globeSky(): Primitive {
  const radii = Cartesian3.multiplyByScalar(Ellipsoid.WGS84.radii, 1.06, new Cartesian3());
  const geometry = EllipsoidGeometry.createGeometry(new EllipsoidGeometry({ radii, stackPartitions: 24, slicePartitions: 48, vertexFormat: VertexFormat.POSITION_ONLY }))!;
  geometry.attributes.position!.componentDatatype = ComponentDatatype.DOUBLE;
  geometry.boundingSphere = new BoundingSphere(Cartesian3.ZERO, radii.x);
  return new Primitive({
    geometryInstances: new GeometryInstance({ geometry }),
    asynchronous: false,
    allowPicking: false,
    appearance: new Appearance({
      translucent: true,
      closed: false,
      material: Material.fromType('Color'),
      renderState: { depthTest: { enabled: true }, cull: { enabled: true, face: CullFace.FRONT } },
      vertexShaderSource: `
        in vec3 position3DHigh;
        in vec3 position3DLow;
        in float batchId;
        out vec3 v_eye;
        void main() {
          vec4 p = czm_computePosition();
          v_eye = (czm_modelViewRelativeToEye * p).xyz;
          gl_Position = czm_modelViewProjectionRelativeToEye * p;
        }`,
      fragmentShaderSource: `
        in vec3 v_eye;
        void main() {
          vec3 ray = normalize((czm_inverseView * vec4(v_eye, 0.0)).xyz);
          // Earth radii, on an Earth made round.
          vec3 squash = vec3(1.0, 1.0, 1.0033641) / 6378137.0;
          vec3 eye = czm_viewerPositionWC * squash;
          ray = normalize(ray * squash);
          float along = max(0.0, -dot(eye, ray));
          float height = max(0.0, length(eye + ray * along) - 1.0);
          float glow = 0.5 * exp(-height * 55.0) + 0.35 * exp(-height * 260.0);
          // Looking up from inside, the band thins out above the horizon.
          if (along == 0.0) glow *= exp(-4.0 * max(0.0, dot(normalize(eye), ray)));
          glow *= smoothstep(0.058, 0.03, height);
          out_FragColor = vec4(0.27, 0.5, 0.55, glow);
        }`,
    }),
  });
}
