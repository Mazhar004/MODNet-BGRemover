/* TensorFlow.js inference for the MODNet architecture in modnet_bg/models.
   Input is one stride-aligned RGB image in NHWC order, normalized to [-1, 1].
   The caller owns both the input and the returned single-channel alpha tensor. */
(() => {
  "use strict";

  function load(tf, buffer) {
    const length = new DataView(buffer).getUint32(0, true);
    if (!length || length % 4 || length > 65536 || length + 4 >= buffer.byteLength) {
      throw new Error("Invalid MODNet weight header.");
    }
    const metadata = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
    const { version, shapes, backbone, attention, heads } = metadata;
    if (version !== 1 || backbone.length !== 19 || attention.length !== 2) {
      throw new Error("Unsupported MODNet weight format.");
    }

    let weights = tf.tidy(() => {
      let offset = length + 4;
      const tensors = shapes.map(shape => {
        const size = shape.reduce((n, dim) => n * dim, 1);
        const data = new Float32Array(buffer, offset, size);
        offset += data.byteLength;
        return tf.tensor(data, shape, "float32");
      });
      if (offset !== buffer.byteLength) throw new Error("Invalid MODNet tensor data.");
      return tensors;
    });

    const resize = (x, scale) => tf.image.resizeBilinear(
      x, [x.shape[1] * scale, x.shape[2] * scale], false, true
    );
    const join = (...xs) => tf.concat(xs, 3);

    function conv(x, spec) {
      return tf.tidy(() => {
        const op = spec.depthwise ? tf.fused.depthwiseConv2d : tf.fused.conv2d;
        // PyTorch pads symmetrically even at stride 2. TF's "same" would
        // shift the sampling grid by one pixel at every downsampling stage.
        const result = op({
          x, filter: weights[spec.kernel], bias: weights[spec.bias],
          strides: spec.stride, activation: spec.relu6 ? "relu6" : "linear",
          pad: spec.stride === 1 ? (spec.pad ? "same" : "valid") : spec.pad,
          dimRoundingMode: spec.stride === 1 ? undefined : "floor",
        });
        if (!spec.instanceEps) return result;

        // The batch-normalized half of IBNorm was folded into the kernel
        // during export. Normalize the other half across spatial axes only.
        const [batch, instance] = tf.split(result, 2, 3);
        const { mean, variance } = tf.moments(instance, [1, 2], true);
        const invStd = tf.rsqrt(tf.add(variance, spec.instanceEps));
        return tf.relu(join(batch, tf.mul(tf.sub(instance, mean), invStd)));
      });
    }

    function encode(image) {
      return tf.tidy(() => {
        let x = image;
        const features = [];
        for (const [index, block] of backbone.entries()) {
          x = tf.tidy(() => {
            const y = block.layers.reduce(conv, x);
            return block.skip ? tf.add(x, y) : y;
          });
          if (index === 1 || index === 3) features.push(x);
        }
        return [...features, x];
      });
    }

    function lowResolution(features) {
      return tf.tidy(() => {
        const pooled = tf.mean(features, [1, 2]);
        const reduced = tf.relu(tf.matMul(pooled, weights[attention[0]]));
        const gates = tf.sigmoid(tf.matMul(reduced, weights[attention[1]]));
        const scaled = tf.mul(features, tf.reshape(gates, [1, 1, 1, features.shape[3]]));
        const lr16 = conv(resize(scaled, 2), heads["lr_branch.conv_lr16x"]);
        return conv(resize(lr16, 2), heads["lr_branch.conv_lr8x"]);
      });
    }

    function highResolution(image, enc2, enc4, lr8) {
      return tf.tidy(() => {
        const half = conv(enc2, heads["hr_branch.tohr_enc2x"]);
        const quarter = conv(enc4, heads["hr_branch.tohr_enc4x"]);
        const hr4 = tf.tidy(() => {
          let x = conv(join(resize(image, 0.5), half), heads["hr_branch.conv_enc2x"]);
          x = conv(join(x, quarter), heads["hr_branch.conv_enc4x"]);
          x = join(x, resize(lr8, 2), resize(image, 0.25));
          for (let i = 0; i < 3; i++) x = conv(x, heads["hr_branch.conv_hr4x." + i]);
          return x;
        });
        let x = join(resize(hr4, 2), half);
        for (let i = 0; i < 4; i++) x = conv(x, heads["hr_branch.conv_hr2x." + i]);
        return x;
      });
    }

    function matte(image) {
      if (!weights) throw new Error("MODNet weights have been released.");
      const [batch, height, width, channels] = image.shape;
      if (image.dtype !== "float32" || image.shape.length !== 4 || batch !== 1 || channels !== 3 ||
          !height || !width || height % 32 || width % 32) {
        throw new Error("MODNet requires a stride-aligned RGB image.");
      }
      return tf.tidy(() => {
        const [enc2, enc4, enc32] = encode(image);
        const lr8 = lowResolution(enc32);
        const hr2 = highResolution(image, enc2, enc4, lr8);
        const fused = tf.tidy(() => {
          const lr4 = conv(resize(lr8, 2), heads["f_branch.conv_lr4x"]);
          return conv(join(resize(lr4, 2), hr2), heads["f_branch.conv_f2x"]);
        });
        const detail = conv(join(resize(fused, 2), image), heads["f_branch.conv_f.0"]);
        return tf.sigmoid(conv(detail, heads["f_branch.conv_f.1"]));
      });
    }

    function dispose() {
      if (weights) tf.dispose(weights);
      weights = null;
    }

    return { matte, dispose };
  }

  globalThis.MODNetModel = { load };
})();
