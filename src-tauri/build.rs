use std::path::{Path, PathBuf};

fn find_vst3_sdk(manifest_dir: &str) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("VST3_SDK_DIR") {
        let p = PathBuf::from(dir);
        if p.join("pluginterfaces/base/funknown.h").exists() {
            return Some(p);
        }
    }

    let local_sdk = Path::new(manifest_dir).join("third_party").join("vst3sdk");
    if local_sdk.join("pluginterfaces/base/funknown.h").exists() {
        return Some(local_sdk);
    }

    let default_sdk = PathBuf::from(r"C:\SDKs\vst3sdk");
    if default_sdk.join("pluginterfaces/base/funknown.h").exists() {
        return Some(default_sdk);
    }

    None
}

fn main() {
    let is_windows = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();

    println!("cargo:rustc-check-cfg=cfg(has_vst3_sdk)");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=VST3_SDK_DIR");

    // 1. Time-stretch bridge (Signalsmith Stretch)
    println!("cargo:rerun-if-changed=cpp/stretch_bridge.cpp");
    println!("cargo:rerun-if-changed=cpp/stretch_bridge.h");
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .file("cpp/stretch_bridge.cpp")
        .include("cpp")
        .include("third_party")
        .include("third_party/signalsmith-stretch")
        .define("_USE_MATH_DEFINES", None)
        .define("NOMINMAX", None)
        .warnings(false)
        .compile("aura_stretch");

    // 2. WASAPI bridge (Windows)
    if is_windows {
        println!("cargo:rerun-if-changed=cpp/wasapi_bridge.cpp");
        println!("cargo:rerun-if-changed=cpp/wasapi_bridge.h");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .file("cpp/wasapi_bridge.cpp")
            .include("cpp")
            .compile("aura_wasapi");

        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=avrt");
        println!("cargo:rustc-link-lib=uuid");
        println!("cargo:rustc-link-lib=propsys");
    }

    // 3. VST3 bridge
    let sdk_root = find_vst3_sdk(&manifest_dir).unwrap_or_else(|| {
        panic!(
            "VST3 SDK not found. Set VST3_SDK_DIR or clone https://github.com/steinbergmedia/vst3sdk into C:\\SDKs\\vst3sdk or {}\\third_party\\vst3sdk",
            manifest_dir
        );
    });

    println!("cargo:rerun-if-changed=cpp/vst3_bridge.cpp");
    println!("cargo:rerun-if-changed=cpp/vst3_bridge.h");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include("cpp")
        .include(&sdk_root)
        .define("SMTG_RENAME_ASSERT", Some("1"))
        .define("RELEASE", Some("1"))
        .define("NOMINMAX", None)
        .define("_CRT_SECURE_NO_WARNINGS", None)
        .warnings(false)
        .file("cpp/vst3_bridge.cpp");

    if is_windows {
        build
            .define("UNICODE", None)
            .define("_UNICODE", None)
            .define("WIN32", None)
            .define("_WINDOWS", None);
    }

    let sdk_sources = [
        "pluginterfaces/base/conststringtable.cpp",
        "pluginterfaces/base/coreiids.cpp",
        "pluginterfaces/base/funknown.cpp",
        "pluginterfaces/base/ustring.cpp",
        "base/source/baseiids.cpp",
        "base/source/fbuffer.cpp",
        "base/source/fdebug.cpp",
        "base/source/fdynlib.cpp",
        "base/source/fobject.cpp",
        "base/source/fstreamer.cpp",
        "base/source/fstring.cpp",
        "base/source/timer.cpp",
        "base/source/updatehandler.cpp",
        "base/thread/source/fcondition.cpp",
        "base/thread/source/flock.cpp",
        "public.sdk/source/common/commoniids.cpp",
        "public.sdk/source/common/commonstringconvert.cpp",
        "public.sdk/source/common/memorystream.cpp",
        "public.sdk/source/vst/vstinitiids.cpp",
        "public.sdk/source/vst/utility/stringconvert.cpp",
        "public.sdk/source/vst/moduleinfo/moduleinfoparser.cpp",
        "public.sdk/source/vst/hosting/connectionproxy.cpp",
        "public.sdk/source/vst/hosting/eventlist.cpp",
        "public.sdk/source/vst/hosting/hostclasses.cpp",
        "public.sdk/source/vst/hosting/module.cpp",
        "public.sdk/source/vst/hosting/parameterchanges.cpp",
        "public.sdk/source/vst/hosting/pluginterfacesupport.cpp",
        "public.sdk/source/vst/hosting/plugprovider.cpp",
        "public.sdk/source/vst/hosting/processdata.cpp",
    ];

    for rel in sdk_sources {
        let p = sdk_root.join(rel);
        if p.exists() {
            build.file(p);
        }
    }

    if is_windows {
        for rel in [
            "public.sdk/source/common/threadchecker_win32.cpp",
            "public.sdk/source/vst/hosting/module_win32.cpp",
        ] {
            let p = sdk_root.join(rel);
            if p.exists() {
                build.file(p);
            }
        }

        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=oleaut32");
        println!("cargo:rustc-link-lib=shell32");
        println!("cargo:rustc-link-lib=shlwapi");
        println!("cargo:rustc-link-lib=advapi32");
        println!("cargo:rustc-link-lib=user32");
    }

    build.compile("aura_vst3_bridge");
    println!("cargo:rustc-cfg=has_vst3_sdk");

    tauri_build::build();
}