"""Run with Python + playwright; optionally set CHROMIUM_EXECUTABLE."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
MODEL = '''<robot name="test"><link name="base"><visual><geometry><box size="1 1 1"/></geometry><material><color rgba="1 0 0 0.5"/></material></visual></link><link name="tip"><visual><geometry><box size="0.2 0.2 1"/></geometry></visual><collision><geometry><sphere radius="0.2"/></geometry></collision></link><joint name="hinge" type="continuous"><parent link="base"/><child link="tip"/><origin xyz="0 0 1" rpy="0 0 0"/><axis xyz="0 1 0"/><limit effort="10" velocity="1"/></joint></robot>'''

with sync_playwright() as p:
    options = dict(headless=True, args=['--no-sandbox'])
    if os.environ.get('CHROMIUM_EXECUTABLE'):
        options['executable_path'] = os.environ['CHROMIUM_EXECUTABLE']
    browser = p.chromium.launch(**options)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto((ROOT / 'urdflex.html').as_uri(), wait_until='domcontentloaded')
    page.get_by_role('button', name='Fit view').wait_for()
    page.wait_for_function('typeof parseURDF === "function"')
    page.evaluate('''() => {
      const assert = (v, m) => { if (!v) throw Error(m); };
      const links = [{name:'a'}, {name:'b'}, {name:'c'}];
      assert(validateModel(links, [{name:'j',parent:'a',child:'b'}]) === null, 'valid forest');
      assert(validateModel(links, [{name:'j',parent:'a',child:'a'}]), 'self cycle');
      assert(validateModel(links, [{name:'j',parent:'a',child:'b'}, {name:'k',parent:'b',child:'a'}]), 'cycle');
      assert(validateModel(links, [{name:'j',parent:'missing',child:'b'}]), 'missing parent');
      assert(validateModel(links, [{name:'j',parent:'a',child:'b'}, {name:'k',parent:'c',child:'b'}]), 'multiple parents');
      assert(validateModel([{name:'a'}, {name:'a'}], []), 'duplicate links');
      assert(validateModel(links, [{name:'j',parent:'a',child:'b'}, {name:'j',parent:'b',child:'c'}]), 'duplicate joints');
      assert(buildTree(links, [{name:'j',parent:'a',child:'a'}]).length === 0, 'safe tree');
      assert(!validateModel([{name:'__proto__'}, {name:'constructor'}], [{name:'j',parent:'__proto__',child:'constructor'}]), 'special names');
      const group = new THREE.Group();
      applyJointTransform(group, {xyz:[1,2,3],rpy:[0,0,Math.PI/2]}, 'prismatic', [1,0,0], 2);
      assert(group.position.distanceTo(new THREE.Vector3(1,4,3)) < 1e-10, 'rotated prismatic axis');
      const r=.4,p=.7,y=-.8;
      const expected = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,0,1),y)
        .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),p))
        .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),r));
      assert(1-Math.abs(originQuaternion([r,p,y]).dot(expected)) < 1e-10, 'RPY rotation');
      assert(jointRange({type:'continuous',limit:{lower:0,upper:0}})[1] === Math.PI, 'continuous limits');
      assert(parseURDF('<robot><link name="a"/><link name="a"/></robot>').error, 'parse rejects duplicates');
      assert(parseURDF('<robot><link name="a"><visual><geometry><box size="NaN 1 1"/></geometry></visual></link></robot>').error, 'parse rejects NaN');
    }''')
    # Inspect the actual viewport's Three.js objects through React's development-neutral fiber state.
    page.evaluate('''() => {
      window.viewportRefs = () => {
        const walk = f => !f ? null : f.type?.name === 'Viewport' ? f : walk(f.child) || walk(f.sibling);
        const fiber = walk(document.getElementById('root')._reactRootContainer.current);
        const refs = []; for (let h=fiber.memoizedState; h; h=h.next) refs.push(h.memoizedState);
        return { scene:refs[1].current, robot:refs[5].current, orbit:refs[8].current };
      };
    }''')
    editor = page.get_by_role('textbox', name='URDF source')
    editor.fill(MODEL)
    page.wait_for_function("viewportRefs().robot?.getObjectByName('tip') != null")
    page.get_by_role('button', name='Joints', exact=True).click()
    slider = page.get_by_role('slider', name='hinge position')
    assert float(slider.get_attribute('min')) < -3
    assert float(slider.get_attribute('max')) > 3
    slider.press('End')
    page.locator('.graph-node').filter(has_text='base').click()
    page.get_by_role('button', name='Collisions', exact=True).click()
    page.get_by_role('button', name='Visuals', exact=True).click()
    page.get_by_role('slider', name='Opacity').evaluate("el => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '40'); el.dispatchEvent(new Event('input', {bubbles:true})); }")
    page.wait_for_timeout(1700)  # Let the active-joint marker timer settle.
    page.evaluate('''() => { const v=viewportRefs(); window.oldRobot=v.robot; window.oldPose=v.robot.getObjectByName('tip').quaternion.clone(); window.oldDistance=v.orbit.distance; }''')
    editor.fill(MODEL.replace('0.2 0.2 1', '0.3 0.2 1'))
    page.wait_for_function('viewportRefs().robot !== oldRobot')
    page.evaluate('''() => {
      const v=viewportRefs(), tip=v.robot.getObjectByName('tip');
      if (1-Math.abs(tip.quaternion.dot(oldPose)) > 1e-10) throw Error('pose reset on edit');
      if (v.orbit.distance !== oldDistance) throw Error('camera reset on edit');
      if (tip.children.find(c=>c.userData.role==='visual').visible) throw Error('visual state lost');
      if (!tip.children.find(c=>c.userData.role==='collision').visible) throw Error('collision state lost');
      const base=v.robot.getObjectByName('base').children.find(c=>c.userData.role==='visual');
      if (Math.abs(base.children[0].material.opacity-.2)>1e-10) throw Error('base opacity lost');
      if (base.children[0].material.emissiveIntensity !== .2) throw Error('selection lost');
      window.oldRobot=v.robot;
    }''')
    current = editor.input_value()
    editor.fill(current + '\n  ')
    page.wait_for_timeout(500)
    assert page.evaluate('viewportRefs().robot === oldRobot'), 'whitespace rebuild'
    editor.fill('<robot>')
    page.wait_for_function("document.querySelector('.status-bar').textContent.includes('Invalid URDF')")
    assert page.evaluate('viewportRefs().robot === oldRobot'), 'invalid edit destroyed preview'
    editor.fill(current)
    page.wait_for_function("document.querySelector('.status-bar').textContent.includes('URDF valid')")
    page.get_by_role('button', name='+ Joint', exact=True).click()
    page.get_by_placeholder('my_joint').fill('bad')
    assert page.get_by_role('button', name='Add', exact=True).is_disabled(), 'duplicate parent allowed'
    page.get_by_role('button', name='Cancel', exact=True).click()
    page.get_by_role('button', name='Fit view').click()
    with page.expect_download() as download:
        page.get_by_role('button', name='Export URDF').click()
    assert download.value.suggested_filename == 'test.urdf'
    page.screenshot(path='/tmp/urdflex-regression-desktop.png')
    page.set_viewport_size({'width': 760, 'height': 900})
    page.wait_for_timeout(200)
    assert page.locator('.viewport-panel').bounding_box()['width'] > 400
    assert page.locator('.source-panel').bounding_box()['width'] == 760
    page.screenshot(path='/tmp/urdflex-regression-tablet.png')
    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_timeout(200)
    assert page.locator('.viewport-panel').bounding_box()['width'] == 390
    assert page.locator('.structure-panel').bounding_box()['width'] == 390
    page.screenshot(path='/tmp/urdflex-regression-mobile.png')
    assert not errors, errors
    browser.close()
    print('PASS: graph validation, URDF transforms, continuous ranges, state preservation, debounce, invalid edits, dialogs, export, responsive layout; no browser errors.')
