import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import * as THREE from "three";

// ─── URDF Parser (supports multiple visuals per link, mesh placeholders, material names) ──
function parseVisual(visual, materialMap) {
  let origin = { xyz: [0, 0, 0], rpy: [0, 0, 0] };
  let geometry = null;
  let material = { color: [0.7, 0.7, 0.7, 1] };

  const originEl = visual.querySelector("origin");
  if (originEl) {
    const xyz = originEl.getAttribute("xyz");
    const rpy = originEl.getAttribute("rpy");
    if (xyz) origin.xyz = xyz.split(/\s+/).filter(Boolean).map(Number);
    if (rpy) origin.rpy = rpy.split(/\s+/).filter(Boolean).map(Number);
  }

  const geomEl = visual.querySelector("geometry");
  if (geomEl) {
    const box = geomEl.querySelector("box");
    const cyl = geomEl.querySelector("cylinder");
    const sph = geomEl.querySelector("sphere");
    const mesh = geomEl.querySelector("mesh");
    if (box) {
      const size = box.getAttribute("size")?.split(/\s+/).filter(Boolean).map(Number) || [0.1, 0.1, 0.1];
      geometry = { type: "box", size };
    } else if (cyl) {
      geometry = {
        type: "cylinder",
        radius: parseFloat(cyl.getAttribute("radius") || 0.05),
        length: parseFloat(cyl.getAttribute("length") || 0.1),
      };
    } else if (sph) {
      geometry = { type: "sphere", radius: parseFloat(sph.getAttribute("radius") || 0.05) };
    } else if (mesh) {
      const filename = mesh.getAttribute("filename") || "";
      geometry = { type: "mesh", filename };
    }
  }

  // Resolve material: check inline color first, then named material map
  const matEl = visual.querySelector("material");
  if (matEl) {
    const colorEl = matEl.querySelector("color");
    if (colorEl) {
      const rgba = colorEl.getAttribute("rgba")?.split(/\s+/).filter(Boolean).map(Number);
      if (rgba) material.color = rgba;
    } else {
      const matName = matEl.getAttribute("name");
      if (matName && materialMap && materialMap[matName]) {
        material.color = materialMap[matName];
      }
    }
  }

  return { origin, geometry, material };
}

function parseURDF(xml) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, "text/xml");
    const errorNode = doc.querySelector("parsererror");
    if (errorNode) return { error: errorNode.textContent, links: [], joints: [], name: "" };

    const robot = doc.querySelector("robot");
    if (!robot) return { error: "No <robot> element found", links: [], joints: [], name: "" };

    const name = robot.getAttribute("name") || "unnamed";
    const links = [];
    const joints = [];
    let hasMeshes = false;

    const directChildren = Array.from(robot.children);

    // Build material name → color map from top-level <material> definitions
    const materialMap = Object.create(null);
    directChildren.filter((el) => el.tagName === "material").forEach((m) => {
      const mName = m.getAttribute("name");
      const colorEl = m.querySelector("color");
      if (mName && colorEl) {
        const rgba = colorEl.getAttribute("rgba")?.split(/\s+/).filter(Boolean).map(Number);
        if (rgba) materialMap[mName] = rgba;
      }
    });

    directChildren.filter((el) => el.tagName === "link").forEach((l) => {
      const linkName = l.getAttribute("name") || "";
      const visualEls = l.querySelectorAll("visual");
      const visuals = [];

      // Parse inertial for mesh placeholder sizing
      let mass = 0;
      const inertialEl = l.querySelector("inertial");
      if (inertialEl) {
        const massEl = inertialEl.querySelector("mass");
        if (massEl) mass = parseFloat(massEl.getAttribute("value") || 0);
      }

      visualEls.forEach((v) => {
        const parsed = parseVisual(v, materialMap);
        if (parsed.geometry) {
          if (parsed.geometry.type === "mesh") {
            hasMeshes = true;
            // Small uniform joint dot — skeleton style
            parsed.geometry = { type: "sphere", radius: 0.012, isMeshPlaceholder: true };
          }
          visuals.push(parsed);
        }
      });

      // Parse collision geometry
      const collisionEls = l.querySelectorAll("collision");
      const collisions = [];
      collisionEls.forEach((c) => {
        const parsed = parseVisual(c, materialMap); // same structure as visual
        if (parsed.geometry) {
          if (parsed.geometry.type === "mesh") {
            parsed.geometry = { type: "sphere", radius: 0.015 };
          }
          collisions.push(parsed);
        }
      });

      links.push({ name: linkName, visuals, collisions, mass });
    });

    directChildren.filter((el) => el.tagName === "joint").forEach((j) => {
      const jointName = j.getAttribute("name") || "";
      const type = j.getAttribute("type") || "fixed";
      const parent = j.querySelector("parent")?.getAttribute("link") || "";
      const child = j.querySelector("child")?.getAttribute("link") || "";
      let origin = { xyz: [0, 0, 0], rpy: [0, 0, 0] };
      let axis = [1, 0, 0];
      let limit = null;

      const originEl = j.querySelector("origin");
      if (originEl) {
        const xyz = originEl.getAttribute("xyz");
        const rpy = originEl.getAttribute("rpy");
        if (xyz) origin.xyz = xyz.split(/\s+/).filter(Boolean).map(Number);
        if (rpy) origin.rpy = rpy.split(/\s+/).filter(Boolean).map(Number);
      }
      const axisEl = j.querySelector("axis");
      if (axisEl) {
        const xyz = axisEl.getAttribute("xyz");
        if (xyz) axis = xyz.split(/\s+/).filter(Boolean).map(Number);
      }
      const limitEl = j.querySelector("limit");
      if (limitEl) {
        limit = {
          lower: parseFloat(limitEl.getAttribute("lower") || 0),
          upper: parseFloat(limitEl.getAttribute("upper") || 0),
          effort: parseFloat(limitEl.getAttribute("effort") || 0),
          velocity: parseFloat(limitEl.getAttribute("velocity") || 0),
        };
      }
      joints.push({ name: jointName, type, parent, child, origin, axis, limit });
    });

    const vector = (v, count) => v.length === count && v.every(Number.isFinite);
    const validOrigin = o => vector(o.xyz, 3) && vector(o.rpy, 3);
    for (const link of links) {
      for (const visual of [...link.visuals, ...link.collisions]) {
        const g = visual.geometry;
        if (!validOrigin(visual.origin) || !vector(visual.material.color, 4) ||
            (g.type === "box" && (!vector(g.size, 3) || g.size.some(v => v <= 0))) ||
            (g.radius != null && (!Number.isFinite(g.radius) || g.radius <= 0)) ||
            (g.length != null && (!Number.isFinite(g.length) || g.length <= 0))) {
          throw new Error(`Invalid geometry, color, or origin on link ${link.name}. Use finite numeric values.`);
        }
      }
    }
    for (const joint of joints) {
      if (!validOrigin(joint.origin) || !vector(joint.axis, 3) || joint.axis.every(v => v === 0) ||
          (joint.limit && (!Object.values(joint.limit).every(Number.isFinite) || joint.limit.lower > joint.limit.upper))) {
        throw new Error(`Invalid origin, axis, or limits on joint ${joint.name}.`);
      }
    }
    const error = validateModel(links, joints);
    return { name, links, joints, error, hasMeshes };
  } catch (e) {
    return { error: e.message, links: [], joints: [], name: "" };
  }
}

function validateModel(links, joints) {
  const names = new Set();
  for (const link of links) {
    if (!link.name || names.has(link.name)) return `Duplicate or empty link name: ${link.name}`;
    names.add(link.name);
  }
  const jointNames = new Set(), parents = new Map(), children = new Map();
  for (const joint of joints) {
    if (!joint.name || jointNames.has(joint.name)) return `Duplicate or empty joint name: ${joint.name}`;
    jointNames.add(joint.name);
    if (!names.has(joint.parent) || !names.has(joint.child)) return `Joint ${joint.name} references a missing link.`;
    if (joint.parent === joint.child) return `Joint ${joint.name} cannot connect a link to itself.`;
    if (parents.has(joint.child)) return `Link ${joint.child} has more than one parent joint.`;
    parents.set(joint.child, joint.parent);
    if (!children.has(joint.parent)) children.set(joint.parent, []);
    children.get(joint.parent).push(joint.child);
  }
  const queue = links.filter(l => !parents.has(l.name)).map(l => l.name);
  let count = 0;
  for (let i = 0; i < queue.length; i++) {
    count++;
    queue.push(...(children.get(queue[i]) || []));
  }
  return count === links.length ? null : "Joint graph contains a cycle.";
}

function buildTree(links, joints) {
  if (validateModel(links, joints)) return [];
  const linkMap = new Map(links.map(l => [l.name, { ...l, children: [] }]));
  const childSet = new Set();
  joints.forEach(j => {
    childSet.add(j.child);
    linkMap.get(j.parent).children.push({ joint: j, link: linkMap.get(j.child) });
  });
  return links.filter(l => !childSet.has(l.name)).map(l => linkMap.get(l.name));
}

function originQuaternion(rpy) {
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(...rpy, "ZYX"));
}

function applyJointTransform(childGroup, origin, type, axis, value) {
  const rotation = originQuaternion(origin.rpy);
  childGroup.position.set(...origin.xyz);
  const direction = new THREE.Vector3(...axis).normalize();
  if (type === "prismatic") childGroup.position.add(direction.multiplyScalar(value).applyQuaternion(rotation));
  if (type === "revolute" || type === "continuous") rotation.multiply(new THREE.Quaternion().setFromAxisAngle(direction, value));
  childGroup.quaternion.copy(rotation);
}

function jointRange(joint) {
  return joint.type === "continuous" ? [-Math.PI, Math.PI] : [joint.limit?.lower ?? -Math.PI, joint.limit?.upper ?? Math.PI];
}

function escapeXML(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const DEFAULT_URDF = `<?xml version="1.0"?>
<robot name="g1_29dof">
  <material name="dark">
    <color rgba="0.2 0.2 0.2 1"/>
  </material>
  <material name="white">
    <color rgba="0.7 0.7 0.7 1"/>
  </material>

  <link name="pelvis">
    <inertial>
      <origin xyz="0 0 -0.07605" rpy="0 0 0"/>
      <mass value="3.813"/>
      <inertia ixx="0.010549" ixy="0" ixz="2.1E-06" iyy="0.0093089" iyz="0" izz="0.0079184"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/pelvis.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
  </link>
  <link name="pelvis_contour_link">
    <inertial>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <mass value="0.001"/>
      <inertia ixx="1e-7" ixy="0" ixz="0" iyy="1e-7" iyz="0" izz="1e-7"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/pelvis_contour_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/pelvis_contour_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="pelvis_contour_joint" type="fixed">
    <parent link="pelvis"/>
    <child link="pelvis_contour_link"/>
  </joint>

  <!-- Legs -->
  <link name="left_hip_pitch_link">
    <inertial>
      <origin xyz="0.002741 0.047791 -0.02606" rpy="0 0 0"/>
      <mass value="1.35"/>
      <inertia ixx="0.001811" ixy="3.68E-05" ixz="-3.44E-05" iyy="0.0014193" iyz="0.000171" izz="0.0012812"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_pitch_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_hip_pitch_joint" type="revolute">
    <origin xyz="0 0.064452 -0.1027" rpy="0 0 0"/>
    <parent link="pelvis"/>
    <child link="left_hip_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-2.5307" upper="2.8798" effort="88" velocity="32"/>
  </joint>
  <link name="left_hip_roll_link">
    <inertial>
      <origin xyz="0.029812 -0.001045 -0.087934" rpy="0 0 0"/>
      <mass value="1.52"/>
      <inertia ixx="0.0023773" ixy="-3.8E-06" ixz="-0.0003908" iyy="0.0024123" iyz="1.84E-05" izz="0.0016595"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_roll_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_hip_roll_joint" type="revolute">
    <origin xyz="0 0.052 -0.030465" rpy="0 -0.1749 0"/>
    <parent link="left_hip_pitch_link"/>
    <child link="left_hip_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-0.5236" upper="2.9671" effort="88" velocity="32"/>
  </joint>
  <link name="left_hip_yaw_link">
    <inertial>
      <origin xyz="-0.057709 -0.010981 -0.15078" rpy="0 0 0"/>
      <mass value="1.702"/>
      <inertia ixx="0.0057774" ixy="-0.0005411" ixz="-0.0023948" iyy="0.0076124" iyz="-0.0007072" izz="0.003149"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_hip_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_hip_yaw_joint" type="revolute">
    <origin xyz="0.025001 0 -0.12412" rpy="0 0 0"/>
    <parent link="left_hip_roll_link"/>
    <child link="left_hip_yaw_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.7576" upper="2.7576" effort="88" velocity="32"/>
  </joint>
  <link name="left_knee_link">
    <inertial>
      <origin xyz="0.005457 0.003964 -0.12074" rpy="0 0 0"/>
      <mass value="1.932"/>
      <inertia ixx="0.011329" ixy="4.82E-05" ixz="-4.49E-05" iyy="0.011277" iyz="-0.0007146" izz="0.0015168"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_knee_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_knee_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_knee_joint" type="revolute">
    <origin xyz="-0.078273 0.0021489 -0.17734" rpy="0 0.1749 0"/>
    <parent link="left_hip_yaw_link"/>
    <child link="left_knee_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-0.087267" upper="2.8798" effort="139" velocity="20"/>
  </joint>
  <link name="left_ankle_pitch_link">
    <inertial>
      <origin xyz="-0.007269 0 0.011137" rpy="0 0 0"/>
      <mass value="0.074"/>
      <inertia ixx="8.4E-06" ixy="0" ixz="-2.9E-06" iyy="1.89E-05" iyz="0" izz="1.26E-05"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_ankle_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_ankle_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_ankle_pitch_joint" type="revolute">
    <origin xyz="0 -9.4445E-05 -0.30001" rpy="0 0 0"/>
    <parent link="left_knee_link"/>
    <child link="left_ankle_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-0.87267" upper="0.5236" effort="35" velocity="30"/>
  </joint>
  <link name="left_ankle_roll_link">
    <inertial>
      <origin xyz="0.026505 0 -0.016425" rpy="0 0 0"/>
      <mass value="0.608"/>
      <inertia ixx="0.0002231" ixy="2E-07" ixz="8.91E-05" iyy="0.0016161" iyz="-1E-07" izz="0.0016667"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_ankle_roll_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="-0.05 0.025 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="-0.05 -0.025 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="0.12 0.03 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="0.12 -0.03 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
  </link>
  <joint name="left_ankle_roll_joint" type="revolute">
    <origin xyz="0 0 -0.017558" rpy="0 0 0"/>
    <parent link="left_ankle_pitch_link"/>
    <child link="left_ankle_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-0.2618" upper="0.2618" effort="35" velocity="30"/>
  </joint>

  <link name="right_hip_pitch_link">
    <inertial>
      <origin xyz="0.002741 -0.047791 -0.02606" rpy="0 0 0"/>
      <mass value="1.35"/>
      <inertia ixx="0.001811" ixy="-3.68E-05" ixz="-3.44E-05" iyy="0.0014193" iyz="-0.000171" izz="0.0012812"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_pitch_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_hip_pitch_joint" type="revolute">
    <origin xyz="0 -0.064452 -0.1027" rpy="0 0 0"/>
    <parent link="pelvis"/>
    <child link="right_hip_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-2.5307" upper="2.8798" effort="88" velocity="32"/>
  </joint>
  <link name="right_hip_roll_link">
    <inertial>
      <origin xyz="0.029812 0.001045 -0.087934" rpy="0 0 0"/>
      <mass value="1.52"/>
      <inertia ixx="0.0023773" ixy="3.8E-06" ixz="-0.0003908" iyy="0.0024123" iyz="-1.84E-05" izz="0.0016595"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_roll_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_hip_roll_joint" type="revolute">
    <origin xyz="0 -0.052 -0.030465" rpy="0 -0.1749 0"/>
    <parent link="right_hip_pitch_link"/>
    <child link="right_hip_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-2.9671" upper="0.5236" effort="88" velocity="32"/>
  </joint>
  <link name="right_hip_yaw_link">
    <inertial>
      <origin xyz="-0.057709 0.010981 -0.15078" rpy="0 0 0"/>
      <mass value="1.702"/>
      <inertia ixx="0.0057774" ixy="0.0005411" ixz="-0.0023948" iyy="0.0076124" iyz="0.0007072" izz="0.003149"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_hip_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_hip_yaw_joint" type="revolute">
    <origin xyz="0.025001 0 -0.12412" rpy="0 0 0"/>
    <parent link="right_hip_roll_link"/>
    <child link="right_hip_yaw_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.7576" upper="2.7576" effort="88" velocity="32"/>
  </joint>
  <link name="right_knee_link">
    <inertial>
      <origin xyz="0.005457 -0.003964 -0.12074" rpy="0 0 0"/>
      <mass value="1.932"/>
      <inertia ixx="0.011329" ixy="-4.82E-05" ixz="4.49E-05" iyy="0.011277" iyz="0.0007146" izz="0.0015168"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_knee_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_knee_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_knee_joint" type="revolute">
    <origin xyz="-0.078273 -0.0021489 -0.17734" rpy="0 0.1749 0"/>
    <parent link="right_hip_yaw_link"/>
    <child link="right_knee_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-0.087267" upper="2.8798" effort="139" velocity="20"/>
  </joint>
  <link name="right_ankle_pitch_link">
    <inertial>
      <origin xyz="-0.007269 0 0.011137" rpy="0 0 0"/>
      <mass value="0.074"/>
      <inertia ixx="8.4E-06" ixy="0" ixz="-2.9E-06" iyy="1.89E-05" iyz="0" izz="1.26E-05"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_ankle_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_ankle_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_ankle_pitch_joint" type="revolute">
    <origin xyz="0 9.4445E-05 -0.30001" rpy="0 0 0"/>
    <parent link="right_knee_link"/>
    <child link="right_ankle_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-0.87267" upper="0.5236" effort="35" velocity="30"/>
  </joint>
  <link name="right_ankle_roll_link">
    <inertial>
      <origin xyz="0.026505 0 -0.016425" rpy="0 0 0"/>
      <mass value="0.608"/>
      <inertia ixx="0.0002231" ixy="-2E-07" ixz="8.91E-05" iyy="0.0016161" iyz="1E-07" izz="0.0016667"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_ankle_roll_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="-0.05 0.025 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="-0.05 -0.025 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="0.12 0.03 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
    <collision>
      <origin xyz="0.12 -0.03 -0.03" rpy="0 0 0"/>
      <geometry><sphere radius="0.005"/></geometry>
    </collision>
  </link>
  <joint name="right_ankle_roll_joint" type="revolute">
    <origin xyz="0 0 -0.017558" rpy="0 0 0"/>
    <parent link="right_ankle_pitch_link"/>
    <child link="right_ankle_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-0.2618" upper="0.2618" effort="35" velocity="30"/>
  </joint>

  <!-- Torso -->
  <link name="waist_yaw_link">
    <inertial>
      <origin xyz="0.003964 0 0.018769" rpy="0 0 0"/>
      <mass value="0.244"/>
      <inertia ixx="9.9587E-05" ixy="-1.833E-06" ixz="-1.2617E-05" iyy="0.00012411" iyz="-1.18E-07" izz="0.00015586"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/waist_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
  </link>
  <joint name="waist_yaw_joint" type="revolute">
    <origin xyz="0 0 0" rpy="0 0 0"/>
    <parent link="pelvis"/>
    <child link="waist_yaw_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.618" upper="2.618" effort="88" velocity="32"/>
  </joint>
  <link name="waist_roll_link">
    <inertial>
      <origin xyz="0 -0.000236 0.010111" rpy="0 0 0"/>
      <mass value="0.047"/>
      <inertia ixx="7.515E-06" ixy="0" ixz="0" iyy="6.398E-06" iyz="9.9E-08" izz="3.988E-06"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/waist_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
  </link>
  <joint name="waist_roll_joint" type="revolute">
    <origin xyz="-0.0039635 0 0.035" rpy="0 0 0"/>
    <parent link="waist_yaw_link"/>
    <child link="waist_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-0.52" upper="0.52" effort="35" velocity="30"/>
  </joint>
  <link name="torso_link">
    <inertial>
      <origin xyz="0.002601 0.000257 0.153719" rpy="0 0 0"/>
      <mass value="8.562"/>
      <inertia ixx="0.065674966" ixy="-8.597E-05" ixz="-0.001737252" iyy="0.053535188" iyz="8.6899E-05" izz="0.030808125"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/torso_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/torso_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="waist_pitch_joint" type="revolute">
    <origin xyz="0 0 0.019" rpy="0 0 0"/>
    <parent link="waist_roll_link"/>
    <child link="torso_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-0.52" upper="0.52" effort="35" velocity="30"/>
  </joint>

  <!-- LOGO -->
  <joint name="logo_joint" type="fixed">
    <origin xyz="0.0039635 0 -0.054" rpy="0 0 0"/>
    <parent link="torso_link"/>
    <child link="logo_link"/>
  </joint>
  <link name="logo_link">
    <inertial>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <mass value="0.001"/>
      <inertia ixx="1e-7" ixy="0" ixz="0" iyy="1e-7" iyz="0" izz="1e-7"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/logo_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/logo_link.STL"/>
      </geometry>
    </collision>
  </link>

  <!-- Head -->
  <link name="head_link">
    <inertial>
      <origin xyz="0.005267 0.000299 0.449869" rpy="0 0 0"/>
      <mass value="1.036"/>
      <inertia ixx="0.004085051" ixy="-2.543E-06" ixz="-6.9455E-05" iyy="0.004185212" iyz="-3.726E-06" izz="0.001807911"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/head_link.STL"/>
      </geometry>
      <material name="dark"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/head_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="head_joint" type="fixed">
    <origin xyz="0.0039635 0 -0.054" rpy="0 0 0"/>
    <parent link="torso_link"/>
    <child link="head_link"/>
  </joint>

  <!-- Waist Support -->
  <link name="waist_support_link">
    <inertial>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <mass value="0.001"/>
      <inertia ixx="1e-7" ixy="0" ixz="0" iyy="1e-7" iyz="0" izz="1e-7"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/waist_support_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/waist_support_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="waist_support_joint" type="fixed">
    <origin xyz="0.0039635 0 -0.054" rpy="0 0 0"/>
    <parent link="torso_link"/>
    <child link="waist_support_link"/>
  </joint>

  <!-- IMU -->
  <link name="imu_in_torso"></link>
  <joint name="imu_in_torso_joint" type="fixed">
    <origin xyz="-0.03959 -0.00224 0.13792" rpy="0 0 0"/>
    <parent link="torso_link"/>
    <child link="imu_in_torso"/>
  </joint>
  <link name="imu_in_pelvis"></link>
  <joint name="imu_in_pelvis_joint" type="fixed">
    <origin xyz="0.04525 0 -0.08339" rpy="0 0 0"/>
    <parent link="pelvis"/>
    <child link="imu_in_pelvis"/>
  </joint>

  <!-- d435 -->
  <link name="d435_link"></link>
  <joint name="d435_joint" type="fixed">
    <origin xyz="0.0576235 0.01753 0.41987" rpy="0 0.8307767239493009 0"/>
    <parent link="torso_link"/>
    <child link="d435_link"/>
  </joint>

  <!-- mid360 -->
  <link name="mid360_link"></link>
  <joint name="mid360_joint" type="fixed">
    <origin xyz="0.0002835 0.00003 0.40618" rpy="0 0.04014257279586953 0"/>
    <parent link="torso_link"/>
    <child link="mid360_link"/>
  </joint>

  <!-- Left Arm -->
  <link name="left_shoulder_pitch_link">
    <inertial>
      <origin xyz="0 0.035892 -0.011628" rpy="0 0 0"/>
      <mass value="0.718"/>
      <inertia ixx="0.0004291" ixy="-9.2E-06" ixz="6.4E-06" iyy="0.000453" iyz="2.26E-05" izz="0.000423"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_shoulder_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0.04 -0.01" rpy="0 1.5707963267948966 0"/>
      <geometry><cylinder radius="0.03" length="0.05"/></geometry>
    </collision>
  </link>
  <joint name="left_shoulder_pitch_joint" type="revolute">
    <origin xyz="0.0039563 0.10022 0.23778" rpy="0.27931 5.4949E-05 -0.00019159"/>
    <parent link="torso_link"/>
    <child link="left_shoulder_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-3.0892" upper="2.6704" effort="25" velocity="37"/>
  </joint>
  <link name="left_shoulder_roll_link">
    <inertial>
      <origin xyz="-0.000227 0.00727 -0.063243" rpy="0 0 0"/>
      <mass value="0.643"/>
      <inertia ixx="0.0006177" ixy="-1E-06" ixz="8.7E-06" iyy="0.0006912" iyz="-5.3E-06" izz="0.0003894"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_shoulder_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="-0.004 0.006 -0.053" rpy="0 0 0"/>
      <geometry><cylinder radius="0.03" length="0.03"/></geometry>
    </collision>
  </link>
  <joint name="left_shoulder_roll_joint" type="revolute">
    <origin xyz="0 0.038 -0.013831" rpy="-0.27925 0 0"/>
    <parent link="left_shoulder_pitch_link"/>
    <child link="left_shoulder_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-1.5882" upper="2.2515" effort="25" velocity="37"/>
  </joint>
  <link name="left_shoulder_yaw_link">
    <inertial>
      <origin xyz="0.010773 -0.002949 -0.072009" rpy="0 0 0"/>
      <mass value="0.734"/>
      <inertia ixx="0.0009988" ixy="7.9E-06" ixz="0.0001412" iyy="0.0010605" iyz="-2.86E-05" izz="0.0004354"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_shoulder_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_shoulder_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_shoulder_yaw_joint" type="revolute">
    <origin xyz="0 0.00624 -0.1032" rpy="0 0 0"/>
    <parent link="left_shoulder_roll_link"/>
    <child link="left_shoulder_yaw_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.618" upper="2.618" effort="25" velocity="37"/>
  </joint>
  <link name="left_elbow_link">
    <inertial>
      <origin xyz="0.064956 0.004454 -0.010062" rpy="0 0 0"/>
      <mass value="0.6"/>
      <inertia ixx="0.0002891" ixy="6.53E-05" ixz="1.72E-05" iyy="0.0004152" iyz="-5.6E-06" izz="0.0004197"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_elbow_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_elbow_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_elbow_joint" type="revolute">
    <origin xyz="0.015783 0 -0.080518" rpy="0 0 0"/>
    <parent link="left_shoulder_yaw_link"/>
    <child link="left_elbow_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.0472" upper="2.0944" effort="25" velocity="37"/>
  </joint>
  <link name="left_wrist_roll_link">
    <inertial>
      <origin xyz="0.01713944778 0.00053759094 0.00000048864" rpy="0 0 0"/>
      <mass value="0.08544498"/>
      <inertia ixx="0.00004821544023" ixy="-0.00000424511021" ixz="0.00000000510599" iyy="0.00003722899093" iyz="-0.00000000123525" izz="0.00005482106541"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_roll_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_wrist_roll_joint" type="revolute">
    <origin xyz="0.100 0.00188791 -0.010" rpy="0 0 0"/>
    <axis xyz="1 0 0"/>
    <parent link="left_elbow_link"/>
    <child link="left_wrist_roll_link"/>
    <limit effort="25" velocity="37" lower="-1.972222054" upper="1.972222054"/>
  </joint>
  <link name="left_wrist_pitch_link">
    <inertial>
      <origin xyz="0.02299989837 -0.00111685314 -0.00111658096" rpy="0 0 0"/>
      <mass value="0.48404956"/>
      <inertia ixx="0.00016579646273" ixy="-0.00001231206746" ixz="0.00001231699194" iyy="0.00042954057410" iyz="0.00000081417712" izz="0.00042953697654"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_wrist_pitch_joint" type="revolute">
    <origin xyz="0.038 0 0" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <parent link="left_wrist_roll_link"/>
    <child link="left_wrist_pitch_link"/>
    <limit effort="5" velocity="22" lower="-1.614429558" upper="1.614429558"/>
  </joint>
  <link name="left_wrist_yaw_link">
    <inertial>
      <origin xyz="0.02200381568 0.00049485096 0.00053861123" rpy="0 0 0"/>
      <mass value="0.08457647"/>
      <inertia ixx="0.00004929128828" ixy="-0.00000045735494" ixz="0.00000445867591" iyy="0.00005973338134" iyz="0.00000043217198" izz="0.00003928083826"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_wrist_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="left_wrist_yaw_joint" type="revolute">
    <origin xyz="0.046 0 0" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <parent link="left_wrist_pitch_link"/>
    <child link="left_wrist_yaw_link"/>
    <limit effort="5" velocity="22" lower="-1.614429558" upper="1.614429558"/>
  </joint>
  <link name="left_rubber_hand">
    <inertial>
      <origin xyz="0.05361310808 -0.00295905240 0.00215413091" rpy="0 0 0"/>
      <mass value="0.170"/>
      <inertia ixx="0.00010099485234748" ixy="0.00003618590790516" ixz="-0.00000074301518642" iyy="0.00028135871571621" iyz="0.00000330189743286" izz="0.00021894770413514"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/left_rubber_hand.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
  </link>
  <joint name="left_hand_palm_joint" type="fixed">
    <origin xyz="0.0415 0.003 0" rpy="0 0 0"/>
    <parent link="left_wrist_yaw_link"/>
    <child link="left_rubber_hand"/>
  </joint>

  <!-- Right Arm -->
  <link name="right_shoulder_pitch_link">
    <inertial>
      <origin xyz="0 -0.035892 -0.011628" rpy="0 0 0"/>
      <mass value="0.718"/>
      <inertia ixx="0.0004291" ixy="9.2E-06" ixz="6.4E-06" iyy="0.000453" iyz="-2.26E-05" izz="0.000423"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_shoulder_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 -0.04 -0.01" rpy="0 1.5707963267948966 0"/>
      <geometry><cylinder radius="0.03" length="0.05"/></geometry>
    </collision>
  </link>
  <joint name="right_shoulder_pitch_joint" type="revolute">
    <origin xyz="0.0039563 -0.10021 0.23778" rpy="-0.27931 5.4949E-05 0.00019159"/>
    <parent link="torso_link"/>
    <child link="right_shoulder_pitch_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-3.0892" upper="2.6704" effort="25" velocity="37"/>
  </joint>
  <link name="right_shoulder_roll_link">
    <inertial>
      <origin xyz="-0.000227 -0.00727 -0.063243" rpy="0 0 0"/>
      <mass value="0.643"/>
      <inertia ixx="0.0006177" ixy="1E-06" ixz="8.7E-06" iyy="0.0006912" iyz="5.3E-06" izz="0.0003894"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_shoulder_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="-0.004 -0.006 -0.053" rpy="0 0 0"/>
      <geometry><cylinder radius="0.03" length="0.03"/></geometry>
    </collision>
  </link>
  <joint name="right_shoulder_roll_joint" type="revolute">
    <origin xyz="0 -0.038 -0.013831" rpy="0.27925 0 0"/>
    <parent link="right_shoulder_pitch_link"/>
    <child link="right_shoulder_roll_link"/>
    <axis xyz="1 0 0"/>
    <limit lower="-2.2515" upper="1.5882" effort="25" velocity="37"/>
  </joint>
  <link name="right_shoulder_yaw_link">
    <inertial>
      <origin xyz="0.010773 0.002949 -0.072009" rpy="0 0 0"/>
      <mass value="0.734"/>
      <inertia ixx="0.0009988" ixy="-7.9E-06" ixz="0.0001412" iyy="0.0010605" iyz="2.86E-05" izz="0.0004354"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_shoulder_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_shoulder_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_shoulder_yaw_joint" type="revolute">
    <origin xyz="0 -0.00624 -0.1032" rpy="0 0 0"/>
    <parent link="right_shoulder_roll_link"/>
    <child link="right_shoulder_yaw_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.618" upper="2.618" effort="25" velocity="37"/>
  </joint>
  <link name="right_elbow_link">
    <inertial>
      <origin xyz="0.064956 -0.004454 -0.010062" rpy="0 0 0"/>
      <mass value="0.6"/>
      <inertia ixx="0.0002891" ixy="-6.53E-05" ixz="1.72E-05" iyy="0.0004152" iyz="5.6E-06" izz="0.0004197"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_elbow_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_elbow_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_elbow_joint" type="revolute">
    <origin xyz="0.015783 0 -0.080518" rpy="0 0 0"/>
    <parent link="right_shoulder_yaw_link"/>
    <child link="right_elbow_link"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.0472" upper="2.0944" effort="25" velocity="37"/>
  </joint>
  <link name="right_wrist_roll_link">
    <inertial>
      <origin xyz="0.01713944778 -0.00053759094 0.00000048864" rpy="0 0 0"/>
      <mass value="0.08544498"/>
      <inertia ixx="0.00004821544023" ixy="0.00000424511021" ixz="0.00000000510599" iyy="0.00003722899093" iyz="0.00000000123525" izz="0.00005482106541"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_roll_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_roll_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_wrist_roll_joint" type="revolute">
    <origin xyz="0.100 -0.00188791 -0.010" rpy="0 0 0"/>
    <axis xyz="1 0 0"/>
    <parent link="right_elbow_link"/>
    <child link="right_wrist_roll_link"/>
    <limit effort="25" velocity="37" lower="-1.972222054" upper="1.972222054"/>
  </joint>
  <link name="right_wrist_pitch_link">
    <inertial>
      <origin xyz="0.02299989837 0.00111685314 -0.00111658096" rpy="0 0 0"/>
      <mass value="0.48404956"/>
      <inertia ixx="0.00016579646273" ixy="0.00001231206746" ixz="0.00001231699194" iyy="0.00042954057410" iyz="-0.00000081417712" izz="0.00042953697654"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_pitch_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_pitch_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_wrist_pitch_joint" type="revolute">
    <origin xyz="0.038 0 0" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <parent link="right_wrist_roll_link"/>
    <child link="right_wrist_pitch_link"/>
    <limit effort="5" velocity="22" lower="-1.614429558" upper="1.614429558"/>
  </joint>
  <link name="right_wrist_yaw_link">
    <inertial>
      <origin xyz="0.02200381568 -0.00049485096 0.00053861123" rpy="0 0 0"/>
      <mass value="0.08457647"/>
      <inertia ixx="0.00004929128828" ixy="0.00000045735494" ixz="0.00000445867591" iyy="0.00005973338134" iyz="-0.00000043217198" izz="0.00003928083826"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_yaw_link.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_wrist_yaw_link.STL"/>
      </geometry>
    </collision>
  </link>
  <joint name="right_wrist_yaw_joint" type="revolute">
    <origin xyz="0.046 0 0" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <parent link="right_wrist_pitch_link"/>
    <child link="right_wrist_yaw_link"/>
    <limit effort="5" velocity="22" lower="-1.614429558" upper="1.614429558"/>
  </joint>
  <link name="right_rubber_hand">
    <inertial>
      <origin xyz="0.05361310808 0.00295905240 0.00215413091" rpy="0 0 0"/>
      <mass value="0.170"/>
      <inertia ixx="0.00010099485234748" ixy="-0.00003618590790516" ixz="-0.00000074301518642" iyy="0.00028135871571621" iyz="-0.00000330189743286" izz="0.00021894770413514"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://g1_description/meshes/right_rubber_hand.STL"/>
      </geometry>
      <material name="white"/>
    </visual>
  </link>
  <joint name="right_hand_palm_joint" type="fixed">
    <origin xyz="0.0415 -0.003 0" rpy="0 0 0"/>
    <parent link="right_wrist_yaw_link"/>
    <child link="right_rubber_hand"/>
  </joint>
</robot>`;

const JOINT_COLORS = {
  fixed: "#6b7280",
  revolute: "#f59e0b",
  continuous: "#10b981",
  prismatic: "#8b5cf6",
  floating: "#ec4899",
  planar: "#06b6d4",
};

const JOINT_ICONS = {
  fixed: "⊠",
  revolute: "↻",
  continuous: "⟳",
  prismatic: "↕",
  floating: "✦",
  planar: "◇",
};

function TreeNode({ node, depth = 0, selectedLink, onSelectLink }) {
  const [expanded, setExpanded] = useState(true);
  const hasChildren = node.children && node.children.length > 0;
  const visualCount = node.visuals?.length || 0;

  return (
    <div>
      <div
        onClick={() => onSelectLink(node.name)}
        style={{
          display: "flex", alignItems: "center", gap: 6, padding: "5px 8px",
          paddingLeft: 12 + Math.min(depth, 6) * 12, cursor: "pointer",
          background: selectedLink === node.name ? "rgba(56,189,248,0.12)" : "transparent",
          borderLeft: selectedLink === node.name ? "2px solid #38bdf8" : "2px solid transparent",
          fontSize: 12, fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
          color: selectedLink === node.name ? "#e2e8f0" : "#94a3b8", transition: "all 0.15s",
        }}
        onMouseEnter={(e) => { if (selectedLink !== node.name) e.currentTarget.style.background = "rgba(255,255,255,0.03)"; }}
        onMouseLeave={(e) => { if (selectedLink !== node.name) e.currentTarget.style.background = "transparent"; }}
      >
        {hasChildren ? (
          <span onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
            style={{ fontSize: 8, color: "#64748b", width: 10, textAlign: "center", userSelect: "none", cursor: "pointer" }}>
            {expanded ? "▼" : "▶"}
          </span>
        ) : <span style={{ width: 10 }} />}
        <span style={{ color: visualCount > 0 ? "#38bdf8" : "#334155", fontSize: 10 }}>■</span>
        <span title={node.name} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.name}</span>
        {visualCount > 1 && (
          <span style={{ fontSize: 9, color: "#8392a5", background: "#1e293b", borderRadius: 3, padding: "0 4px" }}>×{visualCount}</span>
        )}
        {visualCount === 1 && (
          <span style={{ fontSize: 9, color: "#8392a5", textTransform: "uppercase" }}>{node.visuals[0].geometry?.type}</span>
        )}
      </div>
      {expanded && hasChildren && node.children.map((ch, i) => (
        <div key={i}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 8px", paddingLeft: 22 + Math.min(depth, 6) * 12, fontSize: 11, fontFamily: "'JetBrains Mono', 'Fira Code', monospace", color: "#64748b" }}>
            <span style={{ color: JOINT_COLORS[ch.joint.type] || "#6b7280", fontSize: 12 }}>{JOINT_ICONS[ch.joint.type] || "○"}</span>
            <span title={ch.joint.name} style={{ color: "#94a3b8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{ch.joint.name}</span>
            <span style={{ fontSize: 9, padding: "1px 5px", borderRadius: 3, background: (JOINT_COLORS[ch.joint.type] || "#6b7280") + "22", color: JOINT_COLORS[ch.joint.type] }}>{ch.joint.type}</span>
          </div>
          <TreeNode node={ch.link} depth={depth + 1} selectedLink={selectedLink} onSelectLink={onSelectLink} />
        </div>
      ))}
    </div>
  );
}


function Viewport({ parsedData, selectedLink, onSelectLink, jointValues, displayOpts, activeJoint, fitRequest }) {
  const containerRef = useRef(null);
  const sceneRef = useRef(null);
  const rendererRef = useRef(null);
  const cameraRef = useRef(null);
  const meshMapRef = useRef({});
  const robotGroupRef = useRef(null);
  const frameRef = useRef(null);
  const mouseRef = useRef({ isDown: false, button: -1, x: 0, y: 0 });
  const orbitRef = useRef({ theta: Math.PI / 4, phi: Math.PI / 3, distance: 4, target: new THREE.Vector3(0, 0.8, 0) });
  const jointDataRef = useRef([]);
  const markerGroupRef = useRef(null);
  const fittedRef = useRef(false);

  const setupScene = useCallback(() => {
    if (!containerRef.current) return;
    const w = containerRef.current.clientWidth;
    const h = containerRef.current.clientHeight;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f1219);
    scene.fog = new THREE.Fog(0x0f1219, 15, 40);

    const camera = new THREE.PerspectiveCamera(50, w / h, 0.01, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.95;
    containerRef.current.appendChild(renderer.domElement);

    scene.add(new THREE.GridHelper(20, 40, 0x1e293b, 0x151c28));

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.MeshStandardMaterial({ color: 0x0f1219, roughness: 0.9, metalness: 0.1 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.002;
    ground.receiveShadow = true;
    scene.add(ground);

    scene.add(new THREE.AmbientLight(0x667788, 1.0));

    const dirLight = new THREE.DirectionalLight(0xffeedd, 1.2);
    dirLight.position.set(5, 8, 4);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.width = 2048;
    dirLight.shadow.mapSize.height = 2048;
    dirLight.shadow.camera.near = 0.5;
    dirLight.shadow.camera.far = 30;
    dirLight.shadow.camera.left = -6;
    dirLight.shadow.camera.right = 6;
    dirLight.shadow.camera.top = 6;
    dirLight.shadow.camera.bottom = -6;
    scene.add(dirLight);

    const fill = new THREE.DirectionalLight(0x4488cc, 0.8);
    fill.position.set(-4, 5, -2);
    scene.add(fill);
    const rim = new THREE.DirectionalLight(0x88aaff, 0.5);
    rim.position.set(0, 2, -6);
    scene.add(rim);

    sceneRef.current = scene;
    rendererRef.current = renderer;
    cameraRef.current = camera;
  }, []);

  // Build robot geometry — ONLY on parsedData change (not jointValues)
  const buildRobotMeshes = useCallback(() => {
    const scene = sceneRef.current;
    if (!scene || !parsedData) return;

    if (robotGroupRef.current) {
      scene.remove(robotGroupRef.current);
      robotGroupRef.current.traverse((c) => {
        if (c.geometry) c.geometry.dispose();
        if (c.material) {
          if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose());
          else c.material.dispose();
        }
      });
    }
    meshMapRef.current = {};
    jointDataRef.current = [];

    const { links, joints } = parsedData;
    if (!links.length) return;

    const linkGroups = Object.create(null);
    links.forEach((l) => {
      const group = new THREE.Group();
      group.name = l.name;
      linkGroups[l.name] = group;

      // Visual geometry sub-group
      const visualGroup = new THREE.Group();
      visualGroup.userData.role = "visual";
      group.add(visualGroup);

      (l.visuals || []).forEach((vis) => {
        if (!vis.geometry) return;
        let geom;
        const g = vis.geometry;
        if (g.type === "box") geom = new THREE.BoxGeometry(g.size[0], g.size[1], g.size[2]);
        else if (g.type === "cylinder") {
          geom = new THREE.CylinderGeometry(g.radius, g.radius, g.length, 32);
          geom.rotateX(Math.PI / 2);
        }
        else if (g.type === "sphere") geom = new THREE.SphereGeometry(g.radius, 32, 20);

        if (geom) {
          const col = vis.material?.color || [0.7, 0.7, 0.7, 1];
          const isPlaceholder = vis.geometry.isMeshPlaceholder;

          if (isPlaceholder) {
            // Solid joint dot — skeleton style
            const mat = new THREE.MeshBasicMaterial({
              color: new THREE.Color(col[0] * 0.5 + 0.5, col[1] * 0.5 + 0.5, col[2] * 0.5 + 0.5),
            });
            const mesh = new THREE.Mesh(geom, mat);
            mesh.userData.linkName = l.name;
            if (vis.origin) {
              mesh.position.set(vis.origin.xyz[0], vis.origin.xyz[1], vis.origin.xyz[2]);
              mesh.rotation.set(vis.origin.rpy[0], vis.origin.rpy[1], vis.origin.rpy[2], "ZYX");
            }
            visualGroup.add(mesh);
            // Outer glow ring
            const glowGeo = new THREE.SphereGeometry(0.018, 16, 10);
            const glowMat = new THREE.MeshBasicMaterial({
              color: new THREE.Color(col[0], col[1], col[2]),
              transparent: true, opacity: 0.12, depthWrite: false,
            });
            const glow = new THREE.Mesh(glowGeo, glowMat);
            glow.position.copy(mesh.position);
            visualGroup.add(glow);
          } else {
            const mat = new THREE.MeshStandardMaterial({
              color: new THREE.Color(col[0], col[1], col[2]),
              roughness: 0.7, metalness: 0.05,
              transparent: true, opacity: col[3],
            });
            const mesh = new THREE.Mesh(geom, mat);
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            mesh.userData.linkName = l.name;
            if (vis.origin) {
              mesh.position.set(vis.origin.xyz[0], vis.origin.xyz[1], vis.origin.xyz[2]);
              mesh.rotation.set(vis.origin.rpy[0], vis.origin.rpy[1], vis.origin.rpy[2], "ZYX");
            }
            visualGroup.add(mesh);
            const wire = new THREE.LineSegments(
              new THREE.EdgesGeometry(geom),
              new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.02 })
            );
            wire.position.copy(mesh.position);
            wire.rotation.copy(mesh.rotation);
            visualGroup.add(wire);
          }
        }
      });

      // Collision geometry sub-group
      const collisionGroup = new THREE.Group();
      collisionGroup.userData.role = "collision";
      collisionGroup.visible = false;
      group.add(collisionGroup);

      (l.collisions || []).forEach((col) => {
        if (!col.geometry) return;
        let geom;
        const g = col.geometry;
        if (g.type === "box") geom = new THREE.BoxGeometry(g.size[0], g.size[1], g.size[2]);
        else if (g.type === "cylinder") {
          geom = new THREE.CylinderGeometry(g.radius, g.radius, g.length, 16);
          geom.rotateX(Math.PI / 2);
        }
        else if (g.type === "sphere") geom = new THREE.SphereGeometry(g.radius, 16, 12);

        if (geom) {
          const mat = new THREE.MeshBasicMaterial({
            color: 0x22ee66, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide,
          });
          const mesh = new THREE.Mesh(geom, mat);
          if (col.origin) {
            mesh.position.set(col.origin.xyz[0], col.origin.xyz[1], col.origin.xyz[2]);
            mesh.rotation.set(col.origin.rpy[0], col.origin.rpy[1], col.origin.rpy[2], "ZYX");
          }
          collisionGroup.add(mesh);
          const wire = new THREE.LineSegments(
            new THREE.EdgesGeometry(geom),
            new THREE.LineBasicMaterial({ color: 0x22ee66, transparent: true, opacity: 0.5 })
          );
          wire.position.copy(mesh.position);
          wire.rotation.copy(mesh.rotation);
          collisionGroup.add(wire);
        }
      });

      // Origin axes sub-group (only for links with visuals)
      if ((l.visuals || []).length > 0) {
        const originGroup = new THREE.Group();
        originGroup.userData.role = "origin";
        group.add(originGroup);

        const axLen = 0.025;
        [{ dir: [axLen, 0, 0], color: 0xff4444 }, { dir: [0, axLen, 0], color: 0x44ff44 }, { dir: [0, 0, axLen], color: 0x4444ff }].forEach(({ dir, color }) => {
          const pts = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(...dir)];
          originGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5 })));
        });
      }
    });

    // Assemble kinematic chain with default (zero) transforms
    const childSet = new Set();
    joints.forEach((j) => {
      childSet.add(j.child);
      const parentGroup = linkGroups[j.parent];
      const childGroup = linkGroups[j.child];
      if (parentGroup && childGroup) {
        // Set base transform (will be updated by updateJointTransforms)
        childGroup.position.set(j.origin.xyz[0], j.origin.xyz[1], j.origin.xyz[2]);
        childGroup.quaternion.setFromEuler(new THREE.Euler(j.origin.rpy[0], j.origin.rpy[1], j.origin.rpy[2], "ZYX"));
        parentGroup.add(childGroup);

        // Store joint metadata for cheap transform updates
        jointDataRef.current.push({
          name: j.name, type: j.type, axis: j.axis, origin: j.origin,
          childGroup, parentGroup,
        });

        // Bone segment — cylinder connecting parent origin to child origin
        // Skip bones to empty links (sensors, IMUs) that have no visual geometry
        const childLinkData = links.find((l) => l.name === j.child);
        const childHasVisuals = childLinkData && childLinkData.visuals && childLinkData.visuals.length > 0;
        const jColor = JOINT_COLORS[j.type] ? parseInt(JOINT_COLORS[j.type].replace("#", ""), 16) : 0x64748b;
        const originVec = new THREE.Vector3(j.origin.xyz[0], j.origin.xyz[1], j.origin.xyz[2]);
        const len = originVec.length();
        if (len > 0.001 && childHasVisuals) {
          const boneRadius = j.type === "fixed" ? 0.002 : 0.004;
          const boneOpacity = j.type === "fixed" ? 0.35 : 0.7;
          const boneGeo = new THREE.CylinderGeometry(boneRadius, boneRadius * 0.6, len, 6);
          boneGeo.translate(0, len / 2, 0);
          boneGeo.rotateX(Math.PI / 2);
          const boneMat = new THREE.MeshBasicMaterial({ color: jColor, transparent: true, opacity: boneOpacity });
          const bone = new THREE.Mesh(boneGeo, boneMat);
          bone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), originVec.clone().normalize());
          bone.userData.role = "bone";
          parentGroup.add(bone);

          // Thin glow line alongside bone
          const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), originVec]);
          const lineMat = new THREE.LineBasicMaterial({ color: jColor, transparent: true, opacity: 0.15 });
          const line = new THREE.Line(lineGeo, lineMat);
          line.userData.role = "bone";
          parentGroup.add(line);
        }
      }
    });

    const robotGroup = new THREE.Group();
    robotGroup.rotation.x = -Math.PI / 2; // URDF Z-up to Three.js Y-up

    // Marker group — separate child of robotGroup, rebuilt cheaply on joint changes
    const mGroup = new THREE.Group();
    mGroup.name = "joint_markers";
    robotGroup.add(mGroup);
    markerGroupRef.current = mGroup;

    links.forEach((l) => { if (!childSet.has(l.name)) robotGroup.add(linkGroups[l.name]); });
    robotGroup.traverse(c => {
      if (c.material) c.material.userData.baseOpacity = c.material.opacity;
    });
    scene.add(robotGroup);
    robotGroupRef.current = robotGroup;
    meshMapRef.current = linkGroups;

    // Ground the robot; auto-fit only the first model.
    robotGroup.updateMatrixWorld(true);
    const bbox = new THREE.Box3().setFromObject(robotGroup);
    if (!bbox.isEmpty()) {
      // Shift robot down so its lowest point sits on the ground (y=0)
      robotGroup.position.y = -bbox.min.y;
      robotGroup.updateMatrixWorld(true);
      bbox.setFromObject(robotGroup);

      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      bbox.getCenter(center);
      bbox.getSize(size);
      if (!fittedRef.current) {
        orbitRef.current.target.copy(center);
        orbitRef.current.distance = Math.max(Math.max(size.x, size.y, size.z) * 2.5, 1.5);
        fittedRef.current = true;
      }
    }
  }, [parsedData]);

  // Update joint transforms + markers — cheap, runs on every slider change
  const updateJointTransforms = useCallback(() => {
    if (!jointDataRef.current.length) return;

    // Update kinematic chain transforms
    jointDataRef.current.forEach((jd) => {
      const { childGroup, origin, type, axis, name } = jd;
      const jVal = jointValues?.[name] ?? 0;

      applyJointTransform(childGroup, origin, type, axis, jVal);
    });

    // Rebuild markers (lightweight — just torus, lines, cones)
    const mGroup = markerGroupRef.current;
    if (!mGroup) return;

    while (mGroup.children.length > 0) {
      const ch = mGroup.children[0];
      ch.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
      mGroup.remove(ch);
    }

    jointDataRef.current.forEach((jd) => {
      const { childGroup, type, axis: jAxis, name } = jd;
      if (type !== "revolute" && type !== "continuous" && type !== "prismatic") return;
      if (activeJoint && name !== activeJoint) return; // Only show marker for active joint
      if (!activeJoint) return; // Show no markers when no joint is being adjusted

      const jColor = JOINT_COLORS[type] ? parseInt(JOINT_COLORS[type].replace("#", ""), 16) : 0x64748b;
      const jVal = jointValues?.[name] ?? 0;

      // Get marker position in robotGroup-local space
      const mg = new THREE.Group();
      childGroup.updateMatrixWorld(true);
      robotGroupRef.current.updateMatrixWorld(true);
      const wPos = new THREE.Vector3();
      childGroup.getWorldPosition(wPos);
      mg.position.copy(robotGroupRef.current.worldToLocal(wPos.clone()));
      // Inherit parent orientation (markers don't rotate with the joint itself)
      const parentWQ = new THREE.Quaternion();
      if (childGroup.parent) childGroup.parent.getWorldQuaternion(parentWQ);
      const robotWQ = new THREE.Quaternion();
      robotGroupRef.current.getWorldQuaternion(robotWQ);
      mg.quaternion.copy(robotWQ.clone().invert().multiply(parentWQ).multiply(originQuaternion(jd.origin.rpy)));

      if (type === "revolute" || type === "continuous") {
        const ringRadius = 0.06;
        const axVec = new THREE.Vector3(...jAxis).normalize();
        const colorObj = new THREE.Color(jColor);
        const ringQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), axVec);

        // Torus ring
        const torus = new THREE.Mesh(
          new THREE.TorusGeometry(ringRadius, 0.003, 8, 48),
          new THREE.MeshBasicMaterial({ color: colorObj, transparent: true, opacity: 0.85 })
        );
        torus.quaternion.copy(ringQuat);
        mg.add(torus);

        // Swept arc + wedge showing current value
        if (Math.abs(jVal) > 0.01) {
          const arcSegs = Math.max(8, Math.round(Math.abs(jVal) / (Math.PI * 2) * 64));
          const arcPts = [];
          for (let s = 0; s <= arcSegs; s++) {
            const a = (s / arcSegs) * jVal;
            arcPts.push(new THREE.Vector3(Math.cos(a) * ringRadius, Math.sin(a) * ringRadius, 0));
          }
          const arc = new THREE.Line(new THREE.BufferGeometry().setFromPoints(arcPts), new THREE.LineBasicMaterial({ color: 0xffffff }));
          arc.quaternion.copy(ringQuat);
          mg.add(arc);

          const shape = new THREE.Shape();
          shape.moveTo(0, 0);
          for (let s = 0; s <= arcSegs; s++) {
            const a = (s / arcSegs) * jVal;
            shape.lineTo(Math.cos(a) * ringRadius * 0.9, Math.sin(a) * ringRadius * 0.9);
          }
          shape.lineTo(0, 0);
          const wedge = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ color: colorObj, transparent: true, opacity: 0.2, side: THREE.DoubleSide }));
          wedge.quaternion.copy(ringQuat);
          mg.add(wedge);
        }

        // Arrow cone at current angle
        const arrowAngle = jVal || 0;
        const coneGeo = new THREE.ConeGeometry(0.008, 0.024, 8);
        coneGeo.translate(0, 0.012, 0);
        coneGeo.rotateZ(-Math.PI / 2);
        const cone = new THREE.Mesh(coneGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
        cone.position.set(Math.cos(arrowAngle) * ringRadius, Math.sin(arrowAngle) * ringRadius, 0);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3(-Math.sin(arrowAngle), Math.cos(arrowAngle), 0));
        const coneW = new THREE.Group();
        coneW.quaternion.copy(ringQuat);
        coneW.add(cone);
        mg.add(coneW);

        // Zero tick
        const refLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(ringRadius * 0.7, 0, 0), new THREE.Vector3(ringRadius * 1.1, 0, 0)]),
          new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.4 })
        );
        refLine.quaternion.copy(ringQuat);
        mg.add(refLine);

        // Center dot + axis line
        mg.add(new THREE.Mesh(new THREE.SphereGeometry(0.008, 12, 8), new THREE.MeshBasicMaterial({ color: colorObj })));
        mg.add(new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([axVec.clone().multiplyScalar(-0.04), axVec.clone().multiplyScalar(0.04)]),
          new THREE.LineBasicMaterial({ color: jColor, transparent: true, opacity: 0.5 })
        ));
      }

      if (type === "prismatic") {
        const axVec = new THREE.Vector3(...jAxis).normalize();
        mg.add(new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([axVec.clone().multiplyScalar(-0.06), axVec.clone().multiplyScalar(0.06)]),
          new THREE.LineBasicMaterial({ color: jColor, transparent: true, opacity: 0.7 })
        ));
        const cGeo = new THREE.ConeGeometry(0.008, 0.024, 8);
        cGeo.translate(0, 0.012, 0);
        const cMesh = new THREE.Mesh(cGeo, new THREE.MeshBasicMaterial({ color: jColor }));
        cMesh.position.copy(axVec.clone().multiplyScalar(0.06));
        cMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), axVec);
        mg.add(cMesh);
        mg.add(new THREE.Mesh(new THREE.SphereGeometry(0.008, 12, 8), new THREE.MeshBasicMaterial({ color: jColor })));
      }

      mGroup.add(mg);
    });
  }, [jointValues, activeJoint, parsedData]);

  // Setup scene once
  useEffect(() => {
    setupScene();
    return () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
      if (rendererRef.current && containerRef.current) {
        try { containerRef.current.removeChild(rendererRef.current.domElement); } catch (_) {}
        rendererRef.current.dispose();
      }
    };
  }, [setupScene]);

  // Build meshes when URDF changes
  useEffect(() => { buildRobotMeshes(); }, [buildRobotMeshes]);

  // Apply the current pose after a rebuild as well as on slider changes.
  useEffect(() => { updateJointTransforms(); }, [updateJointTransforms]);

  // Apply display options (visibility & opacity)
  useEffect(() => {
    Object.values(meshMapRef.current).forEach((group) => {
      group.traverse((child) => {
        if (child.userData.role === "visual") child.visible = displayOpts.showMesh;
        if (child.userData.role === "origin") child.visible = displayOpts.showOrigin;
        if (child.userData.role === "collision") child.visible = displayOpts.showCollision;
      });
      // Apply opacity to visual meshes
      group.traverse((child) => {
        if (child.isMesh && child.material && child.parent?.userData?.role === "visual") {
          child.material.transparent = true;
          child.material.opacity = child.material.userData?.baseOpacity != null
            ? child.material.userData.baseOpacity * (displayOpts.modelOpacity / 100)
            : displayOpts.modelOpacity / 100;
          child.material.needsUpdate = true;
        }
      });
    });
  }, [displayOpts, parsedData]);

  // Highlight selected link
  useEffect(() => {
    Object.entries(meshMapRef.current).forEach(([name, group]) => {
      group.children.filter(c => c.userData.role === "visual").forEach(visual => visual.traverse((c) => {
        if (c.isMesh && c.material && c.material.emissive) {
          c.material.emissive = name === selectedLink ? new THREE.Color(0x38bdf8) : new THREE.Color(0x000000);
          c.material.emissiveIntensity = name === selectedLink ? 0.2 : 0;
        }
      }));
    });
  }, [selectedLink, parsedData]);


  useEffect(() => {
    if (!robotGroupRef.current) return;
    const box = new THREE.Box3().setFromObject(robotGroupRef.current);
    if (box.isEmpty()) return;
    box.getCenter(orbitRef.current.target);
    const size = box.getSize(new THREE.Vector3());
    orbitRef.current.distance = Math.max(size.x, size.y, size.z, 0.6) * 2.5;
  }, [fitRequest]);

  // Render loop
  useEffect(() => {
    const animate = () => {
      frameRef.current = requestAnimationFrame(animate);
      if (!cameraRef.current || !rendererRef.current || !sceneRef.current) return;
      const { theta, phi, distance, target } = orbitRef.current;
      cameraRef.current.position.set(
        target.x + distance * Math.sin(phi) * Math.cos(theta),
        target.y + distance * Math.cos(phi),
        target.z + distance * Math.sin(phi) * Math.sin(theta)
      );
      cameraRef.current.lookAt(target);
      rendererRef.current.render(sceneRef.current, cameraRef.current);
    };
    animate();
    return () => { if (frameRef.current) cancelAnimationFrame(frameRef.current); };
  }, []);

  // Orbit controls
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onMouseDown = (e) => { mouseRef.current = { isDown: true, button: e.button, x: e.clientX, y: e.clientY }; };
    const onMouseMove = (e) => {
      if (!mouseRef.current.isDown) return;
      const dx = e.clientX - mouseRef.current.x;
      const dy = e.clientY - mouseRef.current.y;
      mouseRef.current.x = e.clientX;
      mouseRef.current.y = e.clientY;
      if (mouseRef.current.button === 0) {
        orbitRef.current.theta -= dx * 0.005;
        orbitRef.current.phi = Math.max(0.1, Math.min(Math.PI - 0.1, orbitRef.current.phi - dy * 0.005));
      } else if (mouseRef.current.button === 2) {
        const cam = cameraRef.current;
        if (!cam) return;
        const fwd = new THREE.Vector3().subVectors(cam.position, orbitRef.current.target).normalize();
        const right = new THREE.Vector3().crossVectors(cam.up, fwd).normalize();
        const up = new THREE.Vector3().crossVectors(fwd, right).normalize();
        const scale = orbitRef.current.distance * 0.001;
        orbitRef.current.target.add(right.multiplyScalar(-dx * scale));
        orbitRef.current.target.add(up.multiplyScalar(dy * scale));
      }
    };
    const onMouseUp = () => { mouseRef.current.isDown = false; };
    const onWheel = (e) => {
      e.preventDefault();
      if (mouseRef.current.isDown) return;
      if (Math.abs(e.deltaY) < 2) return;
      orbitRef.current.distance = Math.max(0.3, Math.min(30, orbitRef.current.distance * (1 + e.deltaY * 0.001)));
    };
    const onContext = (e) => e.preventDefault();
    el.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("contextmenu", onContext);
    return () => {
      el.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("contextmenu", onContext);
    };
  }, []);

  // Resize observer
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      if (!containerRef.current || !rendererRef.current || !cameraRef.current) return;
      const w = containerRef.current.clientWidth;
      const h = containerRef.current.clientHeight;
      rendererRef.current.setSize(w, h);
      cameraRef.current.aspect = w / h;
      cameraRef.current.updateProjectionMatrix();
    });
    if (containerRef.current) ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  return <div ref={containerRef} style={{ width: "100%", height: "100%", cursor: "grab" }} />;
}
function highlightXML(code) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const S = {
    com: "color:#546e7a;font-style:italic", // comments
    pi: "color:#82aaff",   // <?xml?>
    tag: "color:#f07178",  // tag names
    br: "color:#89ddff",   // < > / =
    attr: "color:#ffcb6b", // attribute names
    val: "color:#c3e88d",  // "values"
  };
  const sp = (cls, txt) => `<span style="${S[cls]}">${txt}</span>`;
  let out = "", i = 0, src = code;
  while (i < src.length) {
    // Comment
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const j = end < 0 ? src.length : end + 3;
      out += sp("com", esc(src.slice(i, j)));
      i = j; continue;
    }
    // Processing instruction
    if (src.startsWith("<?", i)) {
      const end = src.indexOf("?>", i + 2);
      const j = end < 0 ? src.length : end + 2;
      out += sp("pi", esc(src.slice(i, j)));
      i = j; continue;
    }
    // Opening or closing tag
    if (src[i] === "<") {
      let j = i + 1, closing = false;
      if (src[j] === "/") { closing = true; j++; }
      // Tag name
      let tagName = "";
      while (j < src.length && /[\w:.\-]/.test(src[j])) { tagName += src[j]; j++; }
      out += sp("br", esc(closing ? "</" : "<")) + (tagName ? sp("tag", esc(tagName)) : "");
      // Attributes until >
      while (j < src.length && src[j] !== ">") {
        if (/\s/.test(src[j])) { out += esc(src[j]); j++; continue; }
        // Self-closing slash
        if (src[j] === "/" && j + 1 < src.length && src[j + 1] === ">") { break; }
        // Attribute name
        let aName = "";
        while (j < src.length && /[\w:.\-]/.test(src[j])) { aName += src[j]; j++; }
        if (aName) out += sp("attr", esc(aName));
        // =
        if (j < src.length && src[j] === "=") { out += sp("br", "="); j++; }
        // Quoted value (double or single)
        if (j < src.length && (src[j] === '"' || src[j] === "'")) {
          const q = src[j];
          let val = q; j++;
          while (j < src.length && src[j] !== q) { val += src[j]; j++; }
          if (j < src.length) { val += q; j++; }
          out += sp("val", esc(val));
          continue;
        }
        // Fallback: emit any unrecognized character and advance
        if (!aName) { out += esc(src[j]); j++; }
      }
      // Close: /> or >
      if (j < src.length && src[j] === "/" && j + 1 < src.length && src[j + 1] === ">") {
        out += sp("br", "/&gt;"); j += 2;
      } else if (j < src.length && src[j] === ">") {
        out += sp("br", "&gt;"); j++;
      }
      i = j; continue;
    }
    // Plain text
    out += esc(src[i]); i++;
  }
  return out;
}

function CodeEditor({ code, onChange }) {
  const textareaRef = useRef(null);
  const lineCountRef = useRef(null);
  const highlightRef = useRef(null);
  const lineCount = useMemo(() => code.split("\n").length, [code]);
  const highlighted = useMemo(() => highlightXML(code), [code]);
  const syncScroll = () => {
    const t = textareaRef.current;
    if (t && lineCountRef.current) lineCountRef.current.scrollTop = t.scrollTop;
    if (t && highlightRef.current) { highlightRef.current.scrollTop = t.scrollTop; highlightRef.current.scrollLeft = t.scrollLeft; }
  };

  return (
    <div style={{ display: "flex", height: "100%", background: "#0b0e14", fontFamily: "'JetBrains Mono', 'Fira Code', monospace" }}>
      <div ref={lineCountRef} style={{ width: 44, padding: "12px 8px 12px 0", textAlign: "right", fontSize: 11, lineHeight: "18px", color: "#6b8096", userSelect: "none", overflow: "hidden", borderRight: "1px solid #1e293b", flexShrink: 0 }}>
        {Array.from({ length: lineCount }, (_, i) => <div key={i}>{i + 1}</div>)}
      </div>
      <div style={{ flex: 1, position: "relative", overflow: "hidden" }}>
        <pre ref={highlightRef} aria-hidden="true" dangerouslySetInnerHTML={{ __html: highlighted + "\n" }}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, margin: 0, padding: "12px", fontSize: 12, lineHeight: "18px", fontFamily: "inherit", whiteSpace: "pre", overflowWrap: "normal", overflow: "auto", color: "#cbd5e1", pointerEvents: "none", tabSize: 2 }} />
        <textarea aria-label="URDF source" ref={textareaRef} value={code} onChange={(e) => onChange(e.target.value)} onScroll={syncScroll} spellCheck={false}
          style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", background: "transparent", color: "transparent", caretColor: "#e2e8f0", border: "none", outline: "none", resize: "none", padding: "12px", fontSize: 12, lineHeight: "18px", fontFamily: "inherit", tabSize: 2, whiteSpace: "pre", overflowWrap: "normal", overflow: "auto", zIndex: 1 }} />
      </div>
    </div>
  );
}

function AddLinkDialog({ links, onAdd, onClose }) {
  const [name, setName] = useState("");
  const [shape, setShape] = useState("box");
  const [sx, setSx] = useState("0.1"); const [sy, setSy] = useState("0.1"); const [sz, setSz] = useState("0.1");
  const [radius, setRadius] = useState("0.05"); const [length, setLength] = useState("0.1");
  const [color, setColor] = useState("#5588bb");

  const generate = () => {
    if (!name.trim() || links.some(l => l.name === name.trim())) return;
    const c = [parseInt(color.slice(1, 3), 16) / 255, parseInt(color.slice(3, 5), 16) / 255, parseInt(color.slice(5, 7), 16) / 255];
    let geom = "";
    if (shape === "box") geom = '<box size="' + sx + " " + sy + " " + sz + '"/>';
    else if (shape === "cylinder") geom = '<cylinder radius="' + radius + '" length="' + length + '"/>';
    else if (shape === "sphere") geom = '<sphere radius="' + radius + '"/>';
    const xml = '\n  <link name="' + escapeXML(name.trim()) + '">\n    <visual>\n      <geometry>\n        ' + geom + '\n      </geometry>\n      <material name="mat_' + escapeXML(name.trim()) + '">\n        <color rgba="' + c[0].toFixed(2) + " " + c[1].toFixed(2) + " " + c[2].toFixed(2) + ' 1"/>\n      </material>\n    </visual>\n  </link>';
    onAdd(xml);
  };

  const inputStyle = { background: "#0f1219", border: "1px solid #1e293b", borderRadius: 4, color: "#e2e8f0", padding: "6px 8px", fontSize: 12, fontFamily: "'JetBrains Mono', monospace", outline: "none", width: "100%", boxSizing: "border-box" };
  const labelStyle = { fontSize: 10, color: "#64748b", textTransform: "uppercase", letterSpacing: 1, marginBottom: 4 };

  return (
    <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100 }}>
      <div style={{ background: "#161b26", border: "1px solid #1e293b", borderRadius: 8, padding: 24, width: 340 }}>
        <div style={{ fontSize: 14, color: "#e2e8f0", marginBottom: 16, fontWeight: 600 }}>Add Link</div>
        <div style={{ marginBottom: 12 }}><div style={labelStyle}>Link Name</div><input value={name} onChange={(e) => setName(e.target.value)} placeholder="my_link" style={inputStyle} /></div>
        <div style={{ marginBottom: 12 }}>
          <div style={labelStyle}>Shape</div>
          <div style={{ display: "flex", gap: 4 }}>
            {["box", "cylinder", "sphere"].map((s) => (
              <button key={s} onClick={() => setShape(s)} style={{ flex: 1, padding: "6px 0", fontSize: 11, borderRadius: 4, cursor: "pointer", background: shape === s ? "#1e3a5f" : "#0f1219", border: shape === s ? "1px solid #38bdf8" : "1px solid #1e293b", color: shape === s ? "#38bdf8" : "#64748b", fontFamily: "'JetBrains Mono', monospace" }}>{s}</button>
            ))}
          </div>
        </div>
        {shape === "box" && (
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            {[["X", sx, setSx], ["Y", sy, setSy], ["Z", sz, setSz]].map(([l, v, set]) => (
              <div key={l} style={{ flex: 1 }}><div style={labelStyle}>{l}</div><input value={v} onChange={(e) => set(e.target.value)} style={inputStyle} /></div>
            ))}
          </div>
        )}
        {(shape === "cylinder" || shape === "sphere") && (
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <div style={{ flex: 1 }}><div style={labelStyle}>Radius</div><input value={radius} onChange={(e) => setRadius(e.target.value)} style={inputStyle} /></div>
            {shape === "cylinder" && <div style={{ flex: 1 }}><div style={labelStyle}>Length</div><input value={length} onChange={(e) => setLength(e.target.value)} style={inputStyle} /></div>}
          </div>
        )}
        <div style={{ marginBottom: 16 }}><div style={labelStyle}>Color</div><input type="color" value={color} onChange={(e) => setColor(e.target.value)} style={{ width: 40, height: 28, border: "1px solid #1e293b", background: "transparent", cursor: "pointer", borderRadius: 4 }} /></div>
        {links.some(l => l.name === name.trim()) && <p role="alert" style={{ color: "#fbbf24", fontSize: 12 }}>A link with this name already exists.</p>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button onClick={onClose} style={{ padding: "6px 16px", background: "#1e293b", border: "none", borderRadius: 4, color: "#94a3b8", cursor: "pointer", fontSize: 12 }}>Cancel</button>
          <button disabled={!name.trim() || links.some(l => l.name === name.trim())} onClick={generate} style={{ padding: "6px 16px", background: "#1e3a5f", border: "1px solid #38bdf8", borderRadius: 4, color: "#38bdf8", cursor: "pointer", fontSize: 12 }}>Add</button>
        </div>
      </div>
    </div>
  );
}

function AddJointDialog({ links, joints, onAdd, onClose }) {
  const [name, setName] = useState(""); const [type, setType] = useState("fixed");
  const [parent, setParent] = useState(links[0]?.name || ""); const [child, setChild] = useState(links[1]?.name || links[0]?.name || "");
  const [ox, setOx] = useState("0"); const [oy, setOy] = useState("0"); const [oz, setOz] = useState("0.1");
  const [ax, setAx] = useState("0"); const [ay, setAy] = useState("0"); const [az, setAz] = useState("1");

  const validationError = !name.trim() ? "Enter a joint name." : validateModel(links, [...joints, { name: name.trim(), parent, child }]);
  const generate = () => {
    if (validationError) return;
    let extra = "";
    if (type !== "fixed") {
      extra = '\n    <axis xyz="' + ax + " " + ay + " " + az + '"/>';
      if (type === "revolute" || type === "prismatic") extra += '\n    <limit lower="-1.57" upper="1.57" effort="10" velocity="1.0"/>';
    }
    const xml = '\n  <joint name="' + escapeXML(name.trim()) + '" type="' + type + '">\n    <parent link="' + escapeXML(parent) + '"/>\n    <child link="' + escapeXML(child) + '"/>\n    <origin xyz="' + ox + " " + oy + " " + oz + '" rpy="0 0 0"/>' + extra + '\n  </joint>';
    onAdd(xml);
  };

  const inputStyle = { background: "#0f1219", border: "1px solid #1e293b", borderRadius: 4, color: "#e2e8f0", padding: "6px 8px", fontSize: 12, fontFamily: "'JetBrains Mono', monospace", outline: "none", width: "100%", boxSizing: "border-box" };
  const selectStyle = { ...inputStyle, cursor: "pointer" };
  const labelStyle = { fontSize: 10, color: "#64748b", textTransform: "uppercase", letterSpacing: 1, marginBottom: 4 };

  return (
    <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100 }}>
      <div style={{ background: "#161b26", border: "1px solid #1e293b", borderRadius: 8, padding: 24, width: 340 }}>
        <div style={{ fontSize: 14, color: "#e2e8f0", marginBottom: 16, fontWeight: 600 }}>Add Joint</div>
        <div style={{ marginBottom: 12 }}><div style={labelStyle}>Joint Name</div><input value={name} onChange={(e) => setName(e.target.value)} placeholder="my_joint" style={inputStyle} /></div>
        <div style={{ marginBottom: 12 }}>
          <div style={labelStyle}>Type</div>
          <select value={type} onChange={(e) => setType(e.target.value)} style={selectStyle}>
            {["fixed", "revolute", "continuous", "prismatic", "floating", "planar"].map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <div style={{ flex: 1 }}><div style={labelStyle}>Parent</div><select value={parent} onChange={(e) => setParent(e.target.value)} style={selectStyle}>{links.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}</select></div>
          <div style={{ flex: 1 }}><div style={labelStyle}>Child</div><select value={child} onChange={(e) => setChild(e.target.value)} style={selectStyle}>{links.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}</select></div>
        </div>
        <div style={{ marginBottom: 12 }}><div style={labelStyle}>Origin XYZ</div><div style={{ display: "flex", gap: 8 }}>{[[ox, setOx], [oy, setOy], [oz, setOz]].map(([v, set], i) => <input key={i} value={v} onChange={(e) => set(e.target.value)} style={{ ...inputStyle, flex: 1 }} />)}</div></div>
        {type !== "fixed" && <div style={{ marginBottom: 12 }}><div style={labelStyle}>Axis XYZ</div><div style={{ display: "flex", gap: 8 }}>{[[ax, setAx], [ay, setAy], [az, setAz]].map(([v, set], i) => <input key={i} value={v} onChange={(e) => set(e.target.value)} style={{ ...inputStyle, flex: 1 }} />)}</div></div>}
        {validationError && <p role="status" style={{ color: "#fbbf24", fontSize: 12, marginBottom: 12 }}>{validationError}</p>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button onClick={onClose} style={{ padding: "6px 16px", background: "#1e293b", border: "none", borderRadius: 4, color: "#94a3b8", cursor: "pointer", fontSize: 12 }}>Cancel</button>
          <button disabled={!!validationError} onClick={generate} style={{ padding: "6px 16px", background: "#1e3a5f", border: "1px solid #38bdf8", borderRadius: 4, color: "#38bdf8", cursor: "pointer", fontSize: 12 }}>Add</button>
        </div>
      </div>
    </div>
  );
}

// ─── Connection Graph (SVG) ────────────────────────────────────
function ConnectionGraph({ parsedData, selectedLink, onSelectLink }) {
  const containerRef = useRef(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const dragRef = useRef({ active: false, sx: 0, sy: 0, px: 0, py: 0 });

  const layout = useMemo(() => {
    if (!parsedData || parsedData.error) return { nodes: [], edges: [] };
    const { links, joints } = parsedData;
    if (!links.length) return { nodes: [], edges: [] };

    const childMap = Object.create(null);
    joints.forEach((j) => {
      if (!childMap[j.parent]) childMap[j.parent] = [];
      childMap[j.parent].push({ joint: j, child: j.child });
    });

    const childSet = new Set(joints.map((j) => j.child));
    const roots = links.filter((l) => !childSet.has(l.name)).map((l) => l.name);
    if (roots.length === 0 && links.length > 0) roots.push(links[0].name);

    const nodePos = Object.create(null);
    const depthCounts = {};
    const queue = roots.map((r) => ({ name: r, depth: 0 }));
    const visited = new Set();

    while (queue.length > 0) {
      const { name, depth } = queue.shift();
      if (visited.has(name)) continue;
      visited.add(name);
      if (!depthCounts[depth]) depthCounts[depth] = 0;
      nodePos[name] = { depth, index: depthCounts[depth]++ };
      (childMap[name] || []).forEach((ch) => {
        if (!visited.has(ch.child)) queue.push({ name: ch.child, depth: depth + 1 });
      });
    }
    links.forEach((l) => {
      if (!nodePos[l.name]) {
        if (!depthCounts[0]) depthCounts[0] = 0;
        nodePos[l.name] = { depth: 0, index: depthCounts[0]++ };
      }
    });

    const gapX = 150, gapY = 56;
    const maxDepth = Math.max(...Object.values(nodePos).map((n) => n.depth), 0);
    const nodes = [];
    for (let d = 0; d <= maxDepth; d++) {
      const atDepth = Object.entries(nodePos).filter(([, v]) => v.depth === d);
      const total = atDepth.length * gapX;
      atDepth.forEach(([name, pos]) => {
        const x = pos.index * gapX - total / 2 + gapX / 2;
        const y = pos.depth * gapY;
        const hasVis = links.find((l) => l.name === name)?.visuals?.length > 0;
        nodes.push({ name, x, y, hasVis });
      });
    }

    const nm = Object.create(null);
    nodes.forEach((n) => (nm[n.name] = n));
    const edges = [];
    joints.forEach((j) => {
      const from = nm[j.parent];
      const to = nm[j.child];
      if (from && to) edges.push({ from, to, joint: j });
    });
    return { nodes, edges };
  }, [parsedData]);

  useEffect(() => {
    if (!containerRef.current || !layout.nodes.length) return;
    const rect = containerRef.current.getBoundingClientRect();
    const xs = layout.nodes.map((n) => n.x);
    const ys = layout.nodes.map((n) => n.y);
    const gW = (Math.max(...xs) - Math.min(...xs)) + 200;
    const gH = (Math.max(...ys) - Math.min(...ys)) + 80;
    const z = Math.min(rect.width / gW, rect.height / gH, 1.4) * 0.85;
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    setZoom(z);
    setPan({ x: rect.width / 2 - cx * z, y: rect.height / 2 - cy * z });
  }, [layout]);

  const onDown = (e) => {
    if (e.target.closest(".graph-node")) return;
    dragRef.current = { active: true, sx: e.clientX, sy: e.clientY, px: pan.x, py: pan.y };
  };
  const onMoveG = useCallback((e) => {
    const d = dragRef.current;
    if (!d.active) return;
    setPan({ x: d.px + e.clientX - d.sx, y: d.py + e.clientY - d.sy });
  }, []);
  const onUpG = useCallback(() => { dragRef.current.active = false; }, []);
  const onWheelG = useCallback((e) => {
    e.preventDefault();
    setZoom((z) => Math.max(0.2, Math.min(3, z * (1 - e.deltaY * 0.002))));
  }, []);

  useEffect(() => {
    window.addEventListener("mousemove", onMoveG);
    window.addEventListener("mouseup", onUpG);
    return () => { window.removeEventListener("mousemove", onMoveG); window.removeEventListener("mouseup", onUpG); };
  }, [onMoveG, onUpG]);

  return (
    <div ref={containerRef} onMouseDown={onDown} onWheel={onWheelG}
      style={{ width: "100%", height: "100%", overflow: "hidden", cursor: "grab", position: "relative", background: "#0b0e14" }}>
      <svg width="100%" height="100%" style={{ position: "absolute", top: 0, left: 0 }}>
        <g transform={`translate(${pan.x},${pan.y}) scale(${zoom})`}>
          {layout.edges.map((e, i) => {
            const jc = JOINT_COLORS[e.joint.type] || "#6b7280";
            const midY = (e.from.y + e.to.y) / 2 + 14;
            return (
              <g key={i}>
                <path
                  d={`M${e.from.x},${e.from.y + 14} C${e.from.x},${midY} ${e.to.x},${midY} ${e.to.x},${e.to.y - 14}`}
                  fill="none" stroke={jc} strokeWidth={1.5} strokeOpacity={0.5}
                />
                <circle cx={(e.from.x + e.to.x) / 2} cy={midY - 4} r={4} fill={jc} fillOpacity={0.4} />
                <title>{e.joint.name} ({e.joint.type})</title>
              </g>
            );
          })}
          {layout.nodes.map((n) => {
            const sel = n.name === selectedLink;
            const w = Math.max(n.name.length * 7.2 + 24, 64);
            return (
              <g key={n.name} className="graph-node" style={{ cursor: "pointer" }} onClick={() => onSelectLink(n.name)}>
                <rect
                  x={n.x - w / 2} y={n.y - 14} width={w} height={28} rx={4}
                  fill={sel ? "#1e3a5f" : "#151c28"}
                  stroke={sel ? "#38bdf8" : n.hasVis ? "#2a3444" : "#1a2030"}
                  strokeWidth={sel ? 1.5 : 1}
                />
                {n.hasVis && <rect x={n.x - w / 2 + 7} y={n.y - 3} width={5} height={5} rx={1} fill="#38bdf8" fillOpacity={0.6} />}
                <text x={n.x + (n.hasVis ? 4 : 0)} y={n.y + 3.5} textAnchor="middle" fontSize={9.5}
                  fill={sel ? "#e2e8f0" : "#94a3b8"} fontFamily="'JetBrains Mono', monospace" fontWeight={sel ? 600 : 400}>
                  {n.name}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
      {layout.nodes.length === 0 && (
        <div style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)", fontSize: 11, color: "#8392a5" }}>No links</div>
      )}
    </div>
  );
}

const APP_CSS = `
.urdflex { --accent: #5eead4; color-scheme: dark; }
.urdflex * { box-sizing: border-box; }
.urdflex button, .urdflex input, .urdflex select { font: inherit; }
.urdflex button { transition: background .15s, border-color .15s, color .15s; }
.urdflex button:disabled { opacity: .4; cursor: not-allowed !important; }
.urdflex button:focus-visible, .urdflex input:focus-visible, .urdflex textarea:focus-visible, .urdflex [tabindex]:focus-visible { outline: 2px solid var(--accent) !important; outline-offset: -2px; }
.urdflex ::-webkit-scrollbar { width: 7px; height: 7px; }
.urdflex ::-webkit-scrollbar-thumb { background: #334155; border-radius: 8px; }
.app-header { height: 64px; flex-shrink: 0; padding: 0 22px; display: flex; align-items: center; gap: 16px; background: #111923; border-bottom: 1px solid #273443; }
.brand-mark { background: #5eead4; color: #102525; width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center; font-size: 22px; font-weight: 700; }
.brand-title { font-size: 17px; font-weight: 700; letter-spacing: -.5px; }
.brand-subtitle { margin-top: 3px; font-size: 10px; color: #94a3b8; letter-spacing: 1.5px; text-transform: uppercase; }
.header-file { border-left: 1px solid #334155; padding-left: 20px; color: #cbd5e1; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.app-action { border: 1px solid #364556; background: #1b2836; color: #e2e8f0; border-radius: 7px; padding: 8px 13px; cursor: pointer; font-size: 12px !important; white-space: nowrap; }
.app-action:hover { background: #293b4d; border-color: #5eead4; }
.app-action.primary { background: #5eead4; color: #102525; border-color: #5eead4; font-weight: 600; }
.workspace { display: flex; flex: 1; min-height: 0; overflow: hidden; }
.status-bar { min-height: 30px; display: flex; align-items: center; gap: 12px; padding: 6px 16px; border-top: 1px solid #273443; background: #111923; color: #94a3b8; font-size: 11px; }
.status-dot { width: 6px; height: 6px; border-radius: 50%; background: #5eead4; flex-shrink: 0; }
.viewport-heading { position: absolute; top: 18px; left: 20px; pointer-events: none; }
.viewport-heading strong { display: block; font-size: 12px; letter-spacing: 1.5px; text-transform: uppercase; color: #cbd5e1; }
.viewport-heading span { display: block; margin-top: 7px; font-size: 11px; color: #94a3b8; }
.display-toolbar { position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; background: #16212fee; box-shadow: 0 8px 30px #0005; border: 1px solid #364556; border-radius: 10px; padding: 9px 12px; font-size: 11px; z-index: 10; white-space: nowrap; }
.display-toggle { background: transparent; color: #94a3b8; border: 1px solid transparent; padding: 6px 8px; border-radius: 5px; cursor: pointer; }
.display-toggle[aria-pressed=true] { background: #24443f; border-color: #39776c; color: #99f6e4; }
@media (max-width: 1100px) { .structure-panel { width: 230px !important; } .source-panel { width: 300px !important; } .display-toolbar { gap: 3px; padding: 6px; } .display-toggle { padding: 5px; } .header-file { display: none; } }
@media (max-width: 800px) { .workspace { flex-wrap: wrap; overflow: auto; } .structure-panel { width: 210px !important; height: 55vh; } .viewport-panel { min-width: calc(100% - 214px) !important; height: 55vh; } .source-panel { width: 100% !important; height: 65vh; } .resize-handle { display: none; } .app-header { padding: 0 12px; gap: 10px; } .brand-subtitle { display: none; } .display-toolbar { flex-wrap: wrap; justify-content: center; width: max-content; max-width: 95%; } }
@media (max-width: 560px) { .structure-panel { width: 100% !important; height: 30vh; } .viewport-panel { width: 100%; min-width: 100% !important; height: 60vh; flex: auto !important; } .app-header { gap: 8px; } .brand-mark { display: none; } .app-action { padding: 8px; } .brand-title { font-size: 15px; } .status-bar { font-size: 10px; gap: 6px; } }
`;

// ─── Main App (3-column: left panel | viewport | graph + code) ─
export default function URDFEditor() {
  const [code, setCode] = useState(DEFAULT_URDF);
  const fileInputRef = useRef(null);
  const loadFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => { setCode(ev.target.result); setJointValues({}); setActiveJoint(null); };
    reader.readAsText(file);
    e.target.value = "";
  };
  const [parsedData, setParsedData] = useState(null);
  const [parseError, setParseError] = useState(null);
  const [pending, setPending] = useState(true);
  const [fitRequest, setFitRequest] = useState(0);
  const signatureRef = useRef("");
  const [selectedLink, setSelectedLink] = useState(null);
  const [tree, setTree] = useState([]);
  const [jointValues, setJointValues] = useState({});
  const [showAddLink, setShowAddLink] = useState(false);
  const [showAddJoint, setShowAddJoint] = useState(false);
  const [activeTab, setActiveTab] = useState("tree");
  const [leftWidth, setLeftWidth] = useState(280);
  const [rightWidth, setRightWidth] = useState(380);
  const [graphHeight, setGraphHeight] = useState(260);
  const isDragL = useRef(false);
  const isDragR = useRef(false);
  const isDragG = useRef(false);
  const [displayOpts, setDisplayOpts] = useState({ showMesh: true, showOrigin: true, showCollision: false, modelOpacity: 100 });
  const [activeJoint, setActiveJoint] = useState(null);
  const activeJointTimer = useRef(null);
  const toggleOpt = (key) => setDisplayOpts((o) => ({ ...o, [key]: !o[key] }));
  const setOpacity = (v) => setDisplayOpts((o) => ({ ...o, modelOpacity: v }));

  useEffect(() => {
    setPending(true);
    const timer = setTimeout(() => {
      const parsed = parseURDF(code);
      setParseError(parsed.error);
      setPending(false);
      if (parsed.error) return;
      const signature = JSON.stringify(parsed);
      if (signature === signatureRef.current) return;
      signatureRef.current = signature;
      setParsedData(parsed);
      setTree(buildTree(parsed.links, parsed.joints));
    }, 250);
    return () => clearTimeout(timer);
  }, [code]);

  useEffect(() => {
    const onMove = (e) => {
      if (isDragL.current) setLeftWidth(Math.max(220, Math.min(450, e.clientX)));
      if (isDragR.current) setRightWidth(Math.max(280, Math.min(600, window.innerWidth - e.clientX)));
      if (isDragG.current) {
        const rp = document.getElementById("right-col");
        if (rp) {
          const rect = rp.getBoundingClientRect();
          setGraphHeight(Math.max(120, Math.min(rect.height - 150, e.clientY - rect.top - 28)));
        }
      }
    };
    const onUp = () => {
      isDragL.current = false; isDragR.current = false; isDragG.current = false;
      document.body.style.cursor = "default"; document.body.style.userSelect = "auto";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
  }, []);

  const addSnippet = (xml) => { const p = code.lastIndexOf("</robot>"); if (p >= 0) setCode(code.slice(0, p) + xml + "\n" + code.slice(p)); setShowAddLink(false); setShowAddJoint(false); };
  const selectedLinkData = parsedData?.links?.find((l) => l.name === selectedLink);
  const selectedJoints = parsedData?.joints?.filter((j) => j.parent === selectedLink || j.child === selectedLink) || [];
  const movableJoints = parsedData?.joints?.filter((j) => j.type === "revolute" || j.type === "continuous" || j.type === "prismatic") || [];

  const startDrag = (ref) => () => { ref.current = true; document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none"; };
  const startDragV = () => { isDragG.current = true; document.body.style.cursor = "row-resize"; document.body.style.userSelect = "none"; };

  const saveFile = () => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/xml" }));
    const a = document.createElement("a");
    a.href = url; a.download = (parsedData?.name || "robot") + ".urdf"; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="urdflex" style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", background: "#0b0e14", color: "#e2e8f0", fontFamily: "Inter, system-ui, sans-serif", overflow: "hidden", position: "relative" }}>
      <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600&display=swap" rel="stylesheet" />
      {showAddLink && <AddLinkDialog links={parsedData?.links || []} onAdd={addSnippet} onClose={() => setShowAddLink(false)} />}
      {showAddJoint && parsedData && <AddJointDialog links={parsedData.links} joints={parsedData.joints} onAdd={addSnippet} onClose={() => setShowAddJoint(false)} />}

      <style>{APP_CSS}</style>
      <header className="app-header">
        <div className="brand-mark" aria-hidden="true">⌘</div>
        <div><div className="brand-title">URDFlex</div><div className="brand-subtitle">Robot workspace</div></div>
        <div className="header-file">{parsedData?.name || "Untitled robot"}.urdf</div>
        <div style={{ flex: 1 }} />
        <button className="app-action" onClick={() => fileInputRef.current?.click()}>Open URDF</button>
        <button className="app-action primary" onClick={saveFile}>Export URDF ↓</button>
      </header>
      <main className="workspace">
      {/* ═══ LEFT PANEL ═══ */}
      <div className="structure-panel" style={{ width: leftWidth, flexShrink: 0, display: "flex", flexDirection: "column", borderRight: "1px solid #1e293b", background: "#0f1219" }}>
        <div style={{ padding: "14px 16px 10px", borderBottom: "1px solid #1e293b" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <span style={{ color: "#5eead4", fontSize: 13 }}>◇</span>
            <span style={{ fontSize: 12, fontWeight: 600, letterSpacing: 1 }}>MODEL EXPLORER</span>
          </div>
          {parsedData && !parsedData.error && <div style={{ fontSize: 11, color: "#64748b" }}>{parsedData.name} — {parsedData.links.length} links, {parsedData.joints.length} joints</div>}
          {parseError && <div role="alert" style={{ maxHeight: 110, overflow: "auto", overflowWrap: "anywhere", fontSize: 11, color: "#ef4444", marginTop: 4, lineHeight: 1.3 }}>⚠ {parseError} — showing last valid preview</div>}
          {parsedData?.hasMeshes && <div style={{ fontSize: 10, color: "#f59e0b", marginTop: 4, lineHeight: 1.3, background: "#78350f22", padding: "4px 6px", borderRadius: 3 }}>⚠ STL meshes shown as skeleton — kinematics & joints fully functional</div>}
        </div>

        <div style={{ display: "flex", borderBottom: "1px solid #1e293b" }}>
          {[["tree", "Structure"], ["joints", "Joints"], ["info", "Info"]].map(([key, label]) => (
            <button key={key} onClick={() => setActiveTab(key)} style={{ flex: 1, padding: "8px 0", background: "transparent", border: "none", borderBottom: activeTab === key ? "2px solid #38bdf8" : "2px solid transparent", color: activeTab === key ? "#e2e8f0" : "#475569", fontSize: 11, cursor: "pointer", fontFamily: "inherit", letterSpacing: 0.5 }}>{label}</button>
          ))}
        </div>

        <div style={{ flex: 1, overflow: "auto" }}>
          {activeTab === "tree" && (
            <div style={{ paddingTop: 4 }}>
              {tree.map((root, i) => <TreeNode key={i} node={root} selectedLink={selectedLink} onSelectLink={setSelectedLink} />)}
              {tree.length === 0 && <div style={{ padding: 16, fontSize: 11, color: "#8392a5", textAlign: "center" }}>No links defined</div>}
            </div>
          )}
          {activeTab === "joints" && (
            <div style={{ padding: 8 }}>
              {movableJoints.length === 0 && <div style={{ padding: 16, fontSize: 11, color: "#8392a5", textAlign: "center" }}>No movable joints</div>}
              {movableJoints.map((j) => {
                const [min, max] = jointRange(j); const val = jointValues[j.name] ?? 0;
                return (
                  <div key={j.name} style={{ marginBottom: 12, padding: "8px", background: "#0b0e14", borderRadius: 4 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                      <span style={{ color: JOINT_COLORS[j.type], fontSize: 12 }}>{JOINT_ICONS[j.type]}</span>
                      <span style={{ fontSize: 11, color: "#94a3b8", flex: 1 }}>{j.name}</span>
                      <span style={{ fontSize: 10, color: "#8392a5", fontVariantNumeric: "tabular-nums" }}>{val.toFixed(2)}</span>
                    </div>
                    <input aria-label={`${j.name} position`} type="range" min={min} max={max} step={0.01} value={val}
                      onInput={(e) => { setActiveJoint(j.name); clearTimeout(activeJointTimer.current); }}
                      onChange={(e) => { setJointValues({ ...jointValues, [j.name]: parseFloat(e.target.value) }); setActiveJoint(j.name); clearTimeout(activeJointTimer.current); activeJointTimer.current = setTimeout(() => setActiveJoint(null), 1500); }}
                      style={{ width: "100%", accentColor: JOINT_COLORS[j.type] }} />
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: "#6b8096", marginTop: 2 }}><span>{min.toFixed(2)}</span><span>{max.toFixed(2)}</span></div>
                  </div>
                );
              })}
              {movableJoints.length > 0 && <button onClick={() => { setJointValues({}); setActiveJoint(null); }} style={{ width: "100%", padding: "6px 0", background: "#1e293b", border: "none", borderRadius: 4, color: "#64748b", fontSize: 11, cursor: "pointer", fontFamily: "inherit", marginTop: 4 }}>Reset All Joints</button>}
            </div>
          )}
          {activeTab === "info" && selectedLinkData && (
            <div style={{ padding: 12 }}>
              <div style={{ fontSize: 13, color: "#e2e8f0", marginBottom: 12, fontWeight: 600 }}>{selectedLinkData.name}</div>
              {selectedLinkData.visuals.length > 0 ? (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 10, color: "#64748b", textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>Visuals ({selectedLinkData.visuals.length})</div>
                  {selectedLinkData.visuals.map((vis, vi) => (
                    <div key={vi} style={{ fontSize: 11, color: "#94a3b8", padding: 8, background: "#0b0e14", borderRadius: 4, marginBottom: 4 }}>
                      <div style={{ color: "#64748b", fontSize: 10, marginBottom: 2 }}>Visual #{vi + 1}</div>
                      <div>Type: {vis.geometry?.type || "none"}</div>
                      {vis.geometry?.size && <div>Size: {vis.geometry.size.join(" × ")}</div>}
                      {vis.geometry?.radius != null && <div>Radius: {vis.geometry.radius}</div>}
                      {vis.geometry?.length != null && <div>Length: {vis.geometry.length}</div>}
                    </div>
                  ))}
                </div>
              ) : <div style={{ fontSize: 11, color: "#8392a5", marginBottom: 12 }}>No visual geometry (virtual link)</div>}
              {selectedJoints.length > 0 && (
                <div>
                  <div style={{ fontSize: 10, color: "#64748b", textTransform: "uppercase", letterSpacing: 1, marginBottom: 6 }}>Connected Joints</div>
                  {selectedJoints.map((j) => (
                    <div key={j.name} style={{ fontSize: 11, color: "#94a3b8", padding: 6, marginBottom: 4, background: "#0b0e14", borderRadius: 4, display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ color: JOINT_COLORS[j.type] }}>{JOINT_ICONS[j.type]}</span><span>{j.name}</span><span style={{ fontSize: 9, color: "#8392a5" }}>({j.type})</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {activeTab === "info" && !selectedLinkData && <div style={{ padding: 16, fontSize: 11, color: "#8392a5", textAlign: "center" }}>Select a link to view details</div>}
        </div>

        <div style={{ padding: 8, borderTop: "1px solid #1e293b", display: "flex", gap: 6 }}>
          <button onClick={() => setShowAddLink(true)} style={{ flex: 1, padding: "7px 0", background: "transparent", border: "1px solid #1e293b", borderRadius: 4, color: "#38bdf8", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#1e3a5f22"; e.currentTarget.style.borderColor = "#38bdf8"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.borderColor = "#1e293b"; }}>+ Link</button>
          <button onClick={() => setShowAddJoint(true)} style={{ flex: 1, padding: "7px 0", background: "transparent", border: "1px solid #1e293b", borderRadius: 4, color: "#f59e0b", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#78350f22"; e.currentTarget.style.borderColor = "#f59e0b"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.borderColor = "#1e293b"; }}>+ Joint</button>
        </div>
      </div>

      {/* Left resize handle */}
      <div className="resize-handle" onMouseDown={startDrag(isDragL)} style={{ width: 4, cursor: "col-resize", background: "transparent", flexShrink: 0 }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "#1e3a5f")} onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")} />

      {/* ═══ CENTER: 3D VIEWPORT ═══ */}
      <div className="viewport-panel" style={{ flex: 1, position: "relative", minWidth: 0 }}>
        <Viewport parsedData={parsedData} selectedLink={selectedLink} onSelectLink={setSelectedLink} jointValues={jointValues} displayOpts={displayOpts} activeJoint={activeJoint} fitRequest={fitRequest} />
        <div className="viewport-heading"><strong>3D Preview</strong><span>Drag to orbit · Right-drag to pan · Scroll to zoom</span></div>
        <button className="app-action" style={{ position: "absolute", top: 16, right: 16 }} onClick={() => setFitRequest(v => v + 1)}>Fit view</button>
        {/* Display options toolbar */}
        <div className="display-toolbar" role="group" aria-label="Preview display">
          {[["showMesh", "Visuals"], ["showOrigin", "Origins"], ["showCollision", "Collisions"]].map(([key, label]) => (
            <button key={key} className="display-toggle" aria-pressed={displayOpts[key]} onClick={() => toggleOpt(key)}>{label}</button>
          ))}
          <span style={{ width: 1, height: 16, background: "#1e293b" }} />
          <label style={{ display: "flex", alignItems: "center", gap: 6, color: "#94a3b8", fontSize: 10, cursor: "pointer", userSelect: "none" }}>
            Opacity
            <input type="range" min={0} max={100} value={displayOpts.modelOpacity} onChange={(e) => setOpacity(Number(e.target.value))}
              style={{ width: 64, height: 4, accentColor: "#38bdf8", cursor: "pointer" }} />
            <span style={{ color: "#64748b", minWidth: 24, textAlign: "right", fontFamily: "monospace", fontSize: 10 }}>{displayOpts.modelOpacity}%</span>
          </label>
        </div>
      </div>

      {/* Right resize handle */}
      <div className="resize-handle" onMouseDown={startDrag(isDragR)} style={{ width: 4, cursor: "col-resize", background: "transparent", flexShrink: 0 }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "#1e3a5f")} onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")} />

      {/* ═══ RIGHT PANEL: Graph + Code ═══ */}
      <div className="source-panel" id="right-col" style={{ width: rightWidth, flexShrink: 0, display: "flex", flexDirection: "column", borderLeft: "1px solid #1e293b", background: "#0f1219" }}>

        {/* Connection Graph */}
        <div style={{ height: 28, display: "flex", alignItems: "center", padding: "0 12px", borderBottom: "1px solid #1e293b", background: "#0d1017", gap: 8, flexShrink: 0 }}>
          <span style={{ fontSize: 11, color: "#64748b" }}>⬡</span>
          <span style={{ fontSize: 11, color: "#64748b" }}>Connection Graph</span>
          <div style={{ flex: 1 }} />
          <span style={{ fontSize: 10, color: "#6b8096" }}>drag to pan · scroll to zoom</span>
        </div>
        <div style={{ height: graphHeight, flexShrink: 0 }}>
          <ConnectionGraph parsedData={parsedData} selectedLink={selectedLink} onSelectLink={setSelectedLink} />
        </div>

        {/* Graph/Code vertical resize handle */}
        <div onMouseDown={startDragV} style={{ height: 4, cursor: "row-resize", background: "transparent", borderTop: "1px solid #1e293b", flexShrink: 0 }}
          onMouseEnter={(e) => (e.currentTarget.style.background = "#1e3a5f")} onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")} />

        {/* Code Editor */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, borderTop: "1px solid #1e293b" }}>
          <div style={{ height: 28, display: "flex", alignItems: "center", padding: "0 12px", borderBottom: "1px solid #1e293b", background: "#0d1017", gap: 8, flexShrink: 0 }}>
            <span style={{ fontSize: 10, color: "#38bdf8" }}>{"<>"}</span>
            <span style={{ fontSize: 11, color: "#64748b" }}>URDF Source</span>
            <div style={{ flex: 1 }} />
            <input ref={fileInputRef} type="file" accept=".urdf,.xml,.xacro" onChange={loadFile} style={{ display: "none" }} />
            <span style={{ fontSize: 10, color: "#6b8096" }}>{code.split("\n").length} lines</span>
          </div>
          <div style={{ flex: 1, minHeight: 0 }}>
            <CodeEditor code={code} onChange={setCode} />
          </div>
        </div>
      </div>
      </main>
      <footer className="status-bar" role="status" aria-live="polite">
        <span className="status-dot" style={{ background: parseError ? "#fbbf24" : pending ? "#94a3b8" : "#5eead4" }} />
        <span>{pending ? "Updating preview…" : parseError ? "Invalid URDF · Last valid preview retained" : "URDF valid"}</span>
        <span style={{ flex: 1 }} />
        <span>{movableJoints.length} movable joints</span><span>Units: m / rad</span>
      </footer>
    </div>
  );
}
