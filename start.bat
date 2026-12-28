@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Python не найден. Установите Python 3.9+ и добавьте его в PATH.
  pause
  exit /b 1
)

python server.py %*
if errorlevel 1 (
  echo.
  echo Сервер завершился с ошибкой. См. сообщение выше.
  pause
)
