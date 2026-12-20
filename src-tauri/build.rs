use std::path::{Path, PathBuf};

fn main() {
    tauri_build::build();

    let sdk_root = std::env::var("VST3_SDK_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(r"C:\SDKs\vst3sdk"));

    if !sdk_root.exists() {
        panic!(
            "VST3 SDK not found at {:?}. Clone https://github.com/steinbergmedia/vst3sdk into C:\\SDKs\\vst3sdk",
            sdk_root
        );
    }

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=cpp/vst3_bridge.h");
    println!("cargo:rerun-if-changed=cpp/vst3_bridge.cpp");
    println!("cargo:rerun-if-changed=cpp/wasapi_bridge.h");
    println!("cargo:rerun-if-changed=cpp/wasapi_bridge.cpp");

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
        "public.sdk/source/common/threadchecker_win32.cpp",
        "public.sdk/source/vst/vstinitiids.cpp",
        "public.sdk/source/vst/utility/stringconvert.cpp",
        "public.sdk/source/vst/moduleinfo/moduleinfoparser.cpp",
        "public.sdk/source/vst/hosting/connectionproxy.cpp",
        "public.sdk/source/vst/hosting/eventlist.cpp",
        "public.sdk/source/vst/hosting/hostclasses.cpp",
        "public.sdk/source/vst/hosting/module.cpp",
        "public.sdk/source/vst/hosting/module_win32.cpp",
        "public.sdk/source/vst/hosting/parameterchanges.cpp",
        "public.sdk/source/vst/hosting/pluginterfacesupport.cpp",
        "public.sdk/source/vst/hosting/plugprovider.cpp",
        "public.sdk/source/vst/hosting/processdata.cpp",
    ];

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include(&sdk_root)
        .include(Path::new("cpp"))
        .define("UNICODE", None)
        .define("_UNICODE", None)
        .define("WIN32", None)
        .define("_WINDOWS", None)
        .define("SMTG_RENAME_ASSERT", Some("1"))
        .define("RELEASE", Some("1"))
        .warnings(false);

    build.file("cpp/vst3_bridge.cpp");
    build.file("cpp/wasapi_bridge.cpp");

    for rel in sdk_sources {
        let p = sdk_root.join(rel);
        if p.exists() {
            build.file(p);
        }
    }

    build.compile("aura_vst3_bridge");

    println!("cargo:rustc-link-lib=ole32");
    println!("cargo:rustc-link-lib=oleaut32");
    println!("cargo:rustc-link-lib=shell32");
    println!("cargo:rustc-link-lib=shlwapi");
    println!("cargo:rustc-link-lib=advapi32");
    println!("cargo:rustc-link-lib=user32");
    println!("cargo:rustc-link-lib=avrt");
    println!("cargo:rustc-link-lib=uuid");
}