# $1 bed  $2 vo_proc  $3 bed gain dB  $4 VO gain dB  $5 final trim dB  $6 out wav
ffmpeg -v error -y -i $1 -i $2 -filter_complex "[0:a]volume=${3}dB[bed];[1:a]volume=${4}dB,pan=stereo|c0=c0|c1=c0,asplit=2[vo][sc];[bed][sc]sidechaincompress=threshold=0.03:ratio=5:attack=25:release=380:knee=4:makeup=1[duck];[duck][vo]amix=inputs=2:normalize=0,volume=${5}dB,alimiter=limit=0.79:attack=3:release=60:level=disabled,aresample=48000[out]" -map "[out]" -c:a pcm_s16le $6
ffmpeg -hide_banner -nostats -i $6 -af ebur128=peak=true -f null - 2>&1 | grep -E "^\s+(I|Peak):" | tr -s ' ' | tr '\n' ' '; echo
