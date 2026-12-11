# SPDX-License-Identifier: MIT
# cinedrive-playerd dev/test build (docs/PLAYER.md §3). Build in Docker: sh native/player/test/run_docker.sh
# The release binary is built by release/build.sh (glibc 2.27, static LGPL FFmpeg subset, plain gcc).
cmake_minimum_required(VERSION 3.13)
project(cinedrive_playerd C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)
add_compile_definitions(_GNU_SOURCE)  # POSIX + Linux APIs (accept4, pipe2, memmem, SO_PEERCRED)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE RelWithDebInfo)
endif()
add_compile_options(-Wall -Wextra -Wno-unused-parameter -Wformat=2 -Wshadow -fstack-protector-strong -D_FORTIFY_SOURCE=2)
option(CD_SANITIZE "Build with ASan/UBSan (tests)" OFF)
if(CD_SANITIZE)
  # -fno-sanitize-recover: a UBSan finding aborts the process (non-zero exit fails the tests) instead
  # of only printing to the player log.
  add_compile_options(-fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address,undefined -fno-sanitize-recover=all)
endif()

find_package(PkgConfig REQUIRED)
# Dev/test: system shared FFmpeg. Release: static LGPL subset (release/build.sh, docs/PLAYER.md §11).
pkg_check_modules(FFMPEG REQUIRED IMPORTED_TARGET libavformat libavcodec libavutil libswscale libswresample)

# Pure parts, no FFmpeg: unit-testable on their own.
add_library(cdcore STATIC src/state.c src/json.c src/adts.c src/mgvf.c src/http.c src/dns.c src/source.c src/log.c src/tracks.c src/id3tag.c src/quiet.c
            src/aring.c src/card.c src/pcm.c)
target_include_directories(cdcore PUBLIC src)
find_package(Threads REQUIRED)
target_link_libraries(cdcore PUBLIC Threads::Threads m ${CMAKE_DL_LIBS})

add_executable(cinedrive-playerd src/main.c src/player.c src/vdec.c src/msdk.c src/atrans.c)
target_include_directories(cinedrive-playerd PRIVATE third_party/mfx)
target_compile_definitions(cinedrive-playerd PRIVATE CD_VERSION="0.1.0-dev")
target_link_libraries(cinedrive-playerd PRIVATE cdcore PkgConfig::FFMPEG Threads::Threads m ${CMAKE_DL_LIBS})

enable_testing()
foreach(t state json adts tracks id3tag quiet mgvf http_url dns net_timeouts aring)
  add_executable(test_${t} test/test_${t}.c)
  target_link_libraries(test_${t} PRIVATE cdcore m)
  add_test(NAME ${t} COMMAND test_${t})
endforeach()

# The audio transcoder (src/atrans.c, docs/PLAYER.md §4.3a) needs FFmpeg: its unit test and the
# measuring tool (CPU, RSS, sync of real codecs; used by integration.py) link it on their own.
add_executable(test_atrans test/test_atrans.c src/atrans.c)
target_link_libraries(test_atrans PRIVATE cdcore PkgConfig::FFMPEG m)
add_test(NAME atrans COMMAND test_atrans)
add_executable(atrans_tool test/atrans_tool.c src/atrans.c)
target_link_libraries(atrans_tool PRIVATE cdcore PkgConfig::FFMPEG m)
# The car card (src/card.c) with our silent ADTS frame (atrans.c): its test also emits the frame (--emit-frame).
add_executable(test_card test/test_card.c src/atrans.c)
target_link_libraries(test_card PRIVATE cdcore PkgConfig::FFMPEG m)
add_test(NAME card COMMAND test_card)

# Test-only FAKE libasound.so.2 (never shipped; docs/PLAYER.md §4.3b): a real-time playback device with per-route
# faults, in its own directory so --pcm-lib names a file called libasound.so.2. The second one lacks snd_pcm_delay.
foreach(v fake_asound fake_asound_nosym)
  add_library(${v} SHARED test/fake_asound.c)
  set_target_properties(${v} PROPERTIES OUTPUT_NAME asound SOVERSION 2 LIBRARY_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/${v})
  set_property(TARGET ${v} PROPERTY COMPILE_OPTIONS -Wall -Wextra -Wno-unused-parameter)  # never sanitized
  set_property(TARGET ${v} PROPERTY LINK_OPTIONS "")
  target_link_libraries(${v} PRIVATE m)
endforeach()
target_compile_definitions(fake_asound_nosym PRIVATE FAKE_ASOUND_NO_DELAY)
add_executable(test_pcm test/test_pcm.c)
target_link_libraries(test_pcm PRIVATE cdcore)
add_test(NAME pcm COMMAND test_pcm $<TARGET_FILE:fake_asound> $<TARGET_FILE:fake_asound_nosym>)

# Test-only LD_PRELOAD shim (never shipped): getaddrinfo that hangs for *.fixture-slow-dns.invalid,
# used by the integration test that checks a stuck DNS lookup cannot block the control socket.
add_library(fake_slow_dns SHARED test/fake_slow_dns.c)
target_link_libraries(fake_slow_dns PRIVATE ${CMAKE_DL_LIBS})
set_property(TARGET fake_slow_dns PROPERTY COMPILE_OPTIONS -Wall -Wextra)  # never sanitized
set_property(TARGET fake_slow_dns PROPERTY LINK_OPTIONS "")

# Test-only FAKE Intel Media SDK + libva (never shipped): lets the MSDK decode loop run in Docker.
add_library(fake_msdk SHARED test/fake_msdk.c)
target_include_directories(fake_msdk PRIVATE third_party/mfx)
target_link_libraries(fake_msdk PRIVATE PkgConfig::FFMPEG)
set_property(TARGET fake_msdk PROPERTY COMPILE_OPTIONS -Wall -Wextra -Wno-unused-parameter)
set_property(TARGET fake_msdk PROPERTY LINK_OPTIONS "")
